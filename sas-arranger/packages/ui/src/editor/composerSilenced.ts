/**
 * Rows the desktop composer silences (S-198, D-072): the catalog marks them
 * (`CatalogTrack.composerSilenced`) and the arranger plays them silent, so
 * every host shows them as silenced with the reason — the editor's
 * `externallyMuted`. ONE wording for the desktop pane and the web, so they
 * can't drift. Pure, tested.
 */
import type { SceneCatalog, TrackId } from '@signalsandsorcery/arranger-contract';

/** Why a row is silent in Compose, as the row and its menu say it. */
export const COMPOSER_SILENCED_REASON = {
  muted: 'muted in Compose',
  solo: 'silent in Compose (solo)',
  bus: 'silent in Compose (its bus is muted)',
} as const;

/** The rows the composer silences, with the reason — ready for `externallyMuted`; undefined when none are. */
export function composerSilencedRows(catalog: SceneCatalog): Partial<Record<TrackId, string>> | undefined {
  const out: Partial<Record<TrackId, string>> = {};
  for (const track of catalog.tracks) {
    const kind = track.composerSilenced;
    if (kind && kind in COMPOSER_SILENCED_REASON) out[track.id] = COMPOSER_SILENCED_REASON[kind];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
