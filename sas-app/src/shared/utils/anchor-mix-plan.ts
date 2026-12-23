/**
 * Anchor Mix, the rules both hosts plan by: which tracks can anchor, and which faders move. No I/O: Desktop measures
 * with its engine, Web with its own renderer.
 */
import { isKickRole, normalizePluginRole } from '../../music-engine/constants/instrument-classification';
import type { AnchorMixSkip, AnchorMixTrackMove } from '../types/anchor-mix.types';
import { isFaderOff, trackFaderDb } from './anchor-mix-math';
import { DB_MAX, DB_MIN, SLIDER_UNITY, dbToSlider } from './volume-conversion';

/** One track in the scene census, across all three track tables. */
export interface AnchorMixTrackRow {
  id: string;
  display_name: string;
  engine_track_id: string | null;
  role: string | null;
  plugin_id: string | null;
  volume: number | null;
  kind: 'synth' | 'sample' | 'audio';
}

/** A render that comes back at or below this is silence, not a level. */
export const SILENT_PEAK_DB = -90;

/** How many kick candidates we are willing to render before giving up on the tie-break. */
export const MAX_ANCHOR_CANDIDATE_RENDERS = 4;

/**
 * Build the per-track move list for a delta. Split out from `planAnchorMix`
 * so the renderer can re-derive a preview for a new target with zero I/O.
 */
export function buildMoves(
  rows: AnchorMixTrackRow[],
  deltaDb: number,
  animatedTrackIds: ReadonlySet<string>
): { tracks: AnchorMixTrackMove[]; skipped: AnchorMixSkip[] } {
  const tracks: AnchorMixTrackMove[] = [];
  const skipped: AnchorMixSkip[] = [];

  for (const row of rows) {
    if (!row.engine_track_id) {
      skipped.push({ trackDbId: row.id, name: row.display_name, reason: 'no-engine-id' });
      continue;
    }
    if (isFaderOff(row.volume)) {
      skipped.push({ trackDbId: row.id, name: row.display_name, reason: 'fader-off' });
      continue;
    }
    if (animatedTrackIds.has(row.id)) {
      skipped.push({ trackDbId: row.id, name: row.display_name, reason: 'animated-fade' });
      continue;
    }
    const fromDb = trackFaderDb(row.volume);
    const toDb = Math.max(DB_MIN, Math.min(DB_MAX, fromDb + deltaDb));
    tracks.push({
      trackDbId: row.id,
      engineTrackId: row.engine_track_id,
      name: row.display_name,
      fromDb,
      toDb,
      fromSlider: typeof row.volume === 'number' ? row.volume : SLIDER_UNITY,
      toSlider: dbToSlider(toDb),
    });
  }

  return { tracks, skipped };
}

/**
 * Kick tracks in the scene, normalising the role first (panel roles reach the
 * `tracks.role` column raw — see the transition-plugin read-time rule).
 */
export function kickCandidates(rows: AnchorMixTrackRow[]): AnchorMixTrackRow[] {
  return rows.filter(
    (r) => r.engine_track_id && !isFaderOff(r.volume) && isKickRole(normalizePluginRole(r.role))
  );
}
