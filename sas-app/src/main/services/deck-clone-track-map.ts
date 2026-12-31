/**
 * S-468 (S-462 / doc 12 R15): how a loop-b deck clone's tracks map back to the source scene's DB tracks.
 *
 * `deck.cloneScene` makes a fresh `perf_<source name>` AudioTrack per direct child of the source scene
 * (DeckManager::cloneSceneToDeck). A clone carries no `sasTrackId`, so the only structural link is the source
 * track the name was derived from: clone name = `perf_` + the SOURCE ENGINE TRACK's name, and that source track
 * carries `sasTrackId` (= its DB UUID). Before this, the loader matched clone names against DB `display_name`
 * across every project (no `project_id`): the `perf_` prefix meant it never matched, and if it had it could have
 * bound another project's row. Ambiguous names (two source tracks with one name) are left unmapped, never
 * first-match-wins.
 */
import { cutText } from '../../shared/cut-text';
import type Database from 'better-sqlite3';

/** Engine track list names are reported at most this long (bridge-interface `name`). */
const ENGINE_NAME_MAX = 64;
const CLONE_PREFIX = 'perf_';

export interface CloneSourceTrackRow {
  id: string;
  volume: number | null;
}

/** The source scene's DB tracks, scoped to the project (CLAUDE.md: scene ids repeat across projects). */
export function loadCloneSourceTracks(
  db: Database.Database,
  sceneId: string,
  projectId: string
): CloneSourceTrackRow[] {
  return db
    .prepare('SELECT id, volume FROM tracks WHERE scene_id = ? AND project_id = ?')
    .all(sceneId, projectId) as CloneSourceTrackRow[];
}

export interface EngineTrackRef {
  id: string;
  name: string;
  sasTrackId?: string;
}

function nameKey(name: string): string {
  return cutText(name, ENGINE_NAME_MAX);
}

/**
 * Map each clone engine track id to its source DB track id. Only tracks whose identity is unambiguous are
 * mapped: the source must be in the source scene, carry a `sasTrackId` that is one of `dbTrackIds`, and its
 * derived clone name must be unique among the source scene's tracks and among the clone's tracks.
 */
export function mapCloneTracksToDb(args: {
  cloneTrackIds: readonly string[];
  sourceTrackIds: readonly string[];
  engineTracks: readonly EngineTrackRef[];
  dbTrackIds: ReadonlySet<string>;
}): Map<string, string> {
  const sourceIds = new Set(args.sourceTrackIds);
  const cloneIds = new Set(args.cloneTrackIds);
  const byCloneName = new Map<string, string | null>(); // null = ambiguous
  for (const t of args.engineTracks) {
    if (!sourceIds.has(t.id)) continue;
    const key = nameKey(CLONE_PREFIX + t.name);
    const db = t.sasTrackId && args.dbTrackIds.has(t.sasTrackId) ? t.sasTrackId : null;
    byCloneName.set(key, byCloneName.has(key) ? null : db);
  }
  const cloneNameCount = new Map<string, number>();
  for (const t of args.engineTracks) {
    if (!cloneIds.has(t.id)) continue;
    const key = nameKey(t.name);
    cloneNameCount.set(key, (cloneNameCount.get(key) ?? 0) + 1);
  }
  const out = new Map<string, string>();
  for (const t of args.engineTracks) {
    if (!cloneIds.has(t.id)) continue;
    const key = nameKey(t.name);
    if (cloneNameCount.get(key) !== 1) continue;
    const db = byCloneName.get(key);
    if (db) out.set(t.id, db);
  }
  return out;
}

/**
 * S-512 (D-392, Steve: "as a general rule we should attempt to preserve mute/solos as much as possible"): map each
 * clone engine track id to the SOURCE ENGINE track it was cloned from, by the same unambiguous name rule as
 * {@link mapCloneTracksToDb} (clone name = `perf_` + source name, unique on both sides) but needing no DB row, so a
 * source track without a `sasTrackId` keeps its mute/solo too.
 */
export function mapCloneTracksToSource(args: {
  cloneTrackIds: readonly string[];
  sourceTrackIds: readonly string[];
  engineTracks: readonly EngineTrackRef[];
}): Map<string, string> {
  const sourceIds = new Set(args.sourceTrackIds);
  const cloneIds = new Set(args.cloneTrackIds);
  const sourceByCloneName = new Map<string, string | null>(); // null = ambiguous
  for (const t of args.engineTracks) {
    if (!sourceIds.has(t.id)) continue;
    const key = nameKey(CLONE_PREFIX + t.name);
    sourceByCloneName.set(key, sourceByCloneName.has(key) ? null : t.id);
  }
  const cloneNameCount = new Map<string, number>();
  for (const t of args.engineTracks) {
    if (!cloneIds.has(t.id)) continue;
    const key = nameKey(t.name);
    cloneNameCount.set(key, (cloneNameCount.get(key) ?? 0) + 1);
  }
  const out = new Map<string, string>();
  for (const t of args.engineTracks) {
    if (!cloneIds.has(t.id)) continue;
    const key = nameKey(t.name);
    if (cloneNameCount.get(key) !== 1) continue;
    const src = sourceByCloneName.get(key);
    if (src) out.set(t.id, src);
  }
  return out;
}

/**
 * S-468 (S-460 #1): the reason text of a `{success:false}` reply. The C++ engine sends `errorMessage`
 * (loadScene, renderOnly), some methods `error` or `reason`; the app used to read only `error`.
 */
export function engineRefusalText(data: unknown): string | undefined {
  if (data === null || typeof data !== 'object') return undefined;
  const d = data as Record<string, unknown>;
  for (const k of ['errorMessage', 'error', 'reason'] as const) {
    const v = d[k];
    if (typeof v === 'string' && v.trim() !== '') return v;
  }
  return undefined;
}
