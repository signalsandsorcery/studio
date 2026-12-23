/**
 * S-395 (SDK 3.23.0) — `PluginHost.getArrangementOutline`: the song order a panel can write for ("the second chorus,
 * after the bridge"). DB only, never the engine, never the project write gate: it answers while the engine renders
 * (S-354: an engine read can sit behind a write).
 *
 * The same reads `arrangement_get` makes (`projectArrangementIdOf` → `loadArrangement` → `buildSceneCatalog` →
 * `summarizeArrangement`), so the `startBar`s are that tool's exactly. Per section, in play order:
 * - `instanceId`, `sceneId`, `sceneName`, `startBar` (1-based song bars) as the summary has them; `bars` = `lengthBars`;
 * - `occurrence`: 1 + the earlier sections of the same scene;
 * - `label`: the instance's RAW label only (the summary's `label` fills in "Chorus (2)" or the scene name);
 * - `role`: S-406 (host brief §2.4) — the section's role in the arrangement's song lyric document, when the model or
 *   the user set a non-empty one there; otherwise absent. Never guessed from a label or a name.
 * An instance whose variant (or the variant's scene) is missing is skipped. `pickupBars` is set when > 0 (S-385).
 */
import type Database from 'better-sqlite3';
import type { ArrangementOutline } from '../../../shared/types/plugin-sdk.types';
import { loadArrangement, projectArrangementIdOf } from './arrangement-store';
import { buildSceneCatalog } from './arrangement-catalog';
import { summarizeArrangement } from './arrangement-editing';
import { outlineFromSummary } from './outline-from-summary';
import { readSongLyrics } from './song-lyrics-store';

export { outlineFromSummary };

/** The project's outline: null when it has no (live) arrangement; `{ sections: [] }` when nothing is placed. */
export function loadArrangementOutline(db: Database.Database, projectId: string): ArrangementOutline | null {
  const arrangementId = projectArrangementIdOf(db, projectId);
  if (!arrangementId) return null;
  const doc = loadArrangement(db, projectId, arrangementId);
  if (!doc) return null;
  return outlineFromSummary(doc, summarizeArrangement(doc, buildSceneCatalog(db, projectId)), readSongLyrics(db, projectId, arrangementId));
}
