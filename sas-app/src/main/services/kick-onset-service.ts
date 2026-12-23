/**
 * Kick-onset derivation for the panel-bus sidechain (kick→bass ducking).
 *
 * Pure DB reads — no engine access, no caching. The sidechain ducker's
 * onsets are ALWAYS derived fresh from the scene's current kick MIDI (never
 * persisted app-side), which is what makes the feature self-healing: new or
 * regenerated kicks reshape the pump on the next push, and scene duplicates
 * re-derive against the clone's own kicks.
 *
 * Trigger-set rule: a track triggers ducking when its role normalizes to a
 * kick family role (KICK_ROLES = kicks/drums/808s — the drum panel writes
 * raw on-disk folder names like 'kick', so normalizePluginRole runs first)
 * AND it is not owned by the requesting panel. That second clause resolves
 * the 808 ambiguity ('808s' is in both KICK_ROLES and BASS_ROLES): a
 * drum-panel 808 triggers the duck, a bass-panel 808 gets ducked.
 *
 * Trigger NOTE rule (full-kit tracks only): 'kicks' and '808s' tracks are
 * dedicated lanes — every note on them is a kick, whatever its pitch. A
 * 'drums'-role track is a WHOLE KIT on one lane (loops, imported MIDI,
 * migration-056 rows), so taking every note would pump on hats and snares
 * too. Those tracks contribute only their GM kick pitches — unless they have
 * none, in which case the kit is mapped off-GM and all notes stand, which is
 * both the pre-filter behaviour and better than a silently dead duck.
 *
 * Velocity: onsets carry a LOOP-RELATIVE velocity in 0..1, normalized so the
 * loudest trigger in the scene is 1.0. The engine scales each hit's depth by
 * it (DuckerPlugin.h), so hard hits duck deeper than ghost notes — and an
 * evenly-programmed loop, where every hit normalizes to 1.0, renders exactly
 * as it did before velocities existed.
 *
 * Units: quarter-notes. `tracks.midi_data` note `startTime`/`duration` are
 * beats-in-quarter-notes despite the names (see project-binding-service
 * getTrackMidiData); `loop_sections.time_signature` is a canonical "N/D"
 * string (migration 078), so one bar = N * 4/D quarter-notes.
 */

import type Database from 'better-sqlite3';
import {
  finalizeOnsets,
  kickOnsetsFromRows,
  noteVelocity,
  parseMeterToBarQn,
  parseNotes,
  type KickOnsetResult,
  type KickTrackRow as TrackRow,
  type RawOnset,
} from '../../shared/audio/kick-onsets';

// The pure part lives in shared/audio/kick-onsets.ts; the old names stay importable from here.
export { deriveGhostOnsets, kickOnsetsFromRows, type KickOnsetResult } from '../../shared/audio/kick-onsets';

/**
 * Union of kick-note onsets across the scene's trigger tracks.
 * Tolerates malformed per-track midi_data (skips the track).
 */
export function deriveKickOnsets(
  db: Database.Database,
  projectId: string,
  sceneId: string,
  excludePluginId: string
): KickOnsetResult {
  const rows = db
    .prepare(
      `SELECT id, role, plugin_id, midi_data FROM tracks
        WHERE scene_id = ? AND project_id = ? AND binding_status != 'deleted'`
    )
    .all(sceneId, projectId) as TrackRow[];

  return kickOnsetsFromRows(rows, excludePluginId);
}

/**
 * Union of note onsets across EXPLICITLY NAMED tracks (by DB id) — the
 * animate surface's generalized "listen" derivation. Unlike deriveKickOnsets
 * there is no role filter and no panel exclusion: the user picked the source
 * tracks, so their notes ARE the trigger set. Same tolerance discipline
 * (malformed midi_data skips the track, never fails the derivation), same
 * units (quarter-notes), same epsilon dedup.
 */
export function deriveTrackOnsets(
  db: Database.Database,
  projectId: string,
  sceneId: string,
  trackDbIds: string[]
): KickOnsetResult {
  if (trackDbIds.length === 0) return { onsetsQn: [], onsetVels: [], kickTrackCount: 0 };

  const placeholders = trackDbIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT id, role, plugin_id, midi_data FROM tracks
        WHERE id IN (${placeholders})
          AND scene_id = ? AND project_id = ? AND binding_status != 'deleted'`
    )
    .all(...trackDbIds, sceneId, projectId) as TrackRow[];

  const onsets: RawOnset[] = [];
  let contributingTracks = 0;

  for (const row of rows) {
    const notes = parseNotes(row.midi_data);
    if (!notes) continue;

    let contributed = false;
    for (const note of notes) {
      if (typeof note?.startTime !== 'number' || !Number.isFinite(note.startTime)) continue;
      if (note.startTime < 0) continue;
      onsets.push({ qn: note.startTime, velocity: noteVelocity(note) });
      contributed = true;
    }
    if (contributed) contributingTracks++;
  }

  return finalizeOnsets(onsets, contributingTracks);
}

/**
 * The scene's loop span in quarter-notes (bars × N × 4/D), the ducker's wrap
 * length. Returns 0 (= never wrap) when the scene has no bar count yet.
 */
export function deriveSceneLoopQn(
  db: Database.Database,
  projectId: string,
  sceneId: string
): number {
  const row = db
    .prepare(
      `SELECT length_bars, time_signature FROM loop_sections
        WHERE id = ? AND project_id = ?`
    )
    .get(sceneId, projectId) as { length_bars: number | null; time_signature: string | null } | undefined;

  const bars = row?.length_bars ?? 0;
  if (!bars || bars <= 0) return 0;

  return bars * parseMeterToBarQn(row?.time_signature ?? null);
}

/**
 * One bar of the scene in quarter-notes (N × 4/D from the scene's meter,
 * defaulting to 4/4). Used by the motion filter's per-bar rate patterns —
 * same meter source as deriveSceneLoopQn, usable even before the scene has
 * a bar count.
 */
export function deriveSceneBarQn(
  db: Database.Database,
  projectId: string,
  sceneId: string
): number {
  const row = db
    .prepare(
      `SELECT time_signature FROM loop_sections
        WHERE id = ? AND project_id = ?`
    )
    .get(sceneId, projectId) as { time_signature: string | null } | undefined;

  return parseMeterToBarQn(row?.time_signature ?? null);
}
