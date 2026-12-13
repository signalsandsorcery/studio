/**
 * Shared DB helpers for creating a faithful COPY of a track row in another
 * scene — extracted from `src/main/tools/track-import-tools.ts` (Phase T) so
 * both `import_track_from_scene` and the Transition Designer service build
 * layer copies through one implementation.
 *
 * All queries are project-scoped per the Database Query Scoping Rule.
 */

import { v4 as uuidv4 } from 'uuid';

export type DbRow = Record<string, unknown>;
type Db = import('better-sqlite3').Database;

/** Next track_index for an append into the destination scene (tracks / audio_tracks). */
export function nextTrackIndex(
  db: Db,
  table: 'tracks' | 'audio_tracks',
  dbSceneId: string,
  projectId: string,
): number {
  const row = db
    .prepare(`SELECT MAX(track_index) AS maxIdx FROM ${table} WHERE scene_id = ? AND project_id = ?`)
    .get(dbSceneId, projectId) as { maxIdx: number | null } | undefined;
  return (typeof row?.maxIdx === 'number' ? row.maxIdx : -1) + 1;
}

/**
 * Suffix the copied name so Migration 051's UNIQUE(project_id, scene_id,
 * display_name) holds. `suffixWord` labels the disambiguator (import passes
 * the default 'imported'; transition layers pass 'alt').
 */
export function uniqueDisplayName(
  db: Db,
  table: 'tracks' | 'sample_tracks' | 'audio_tracks',
  base: string,
  dbSceneId: string,
  projectId: string,
  suffixWord = 'imported',
): string {
  const taken = new Set(
    (db
      .prepare(`SELECT display_name FROM ${table} WHERE scene_id = ? AND project_id = ?`)
      .all(dbSceneId, projectId) as Array<{ display_name: string }>).map((r) => r.display_name),
  );
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base} (${suffixWord}${i === 2 ? '' : ` ${i}`})`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base} (${uuidv4().slice(0, 8)})`;
}

/**
 * INSERT a faithful copy of `sourceRow` into `table`, overriding the re-keyed
 * columns. Copying the full row (SELECT *) keeps the copy schema-drift-proof —
 * every content column (preset_state, fx_preset_data, role, layer_family,
 * volume, …) carries over without enumerating it.
 */
export function insertCopiedRow(
  db: Db,
  table: string,
  sourceRow: DbRow,
  overrides: DbRow,
): void {
  const merged: DbRow = { ...sourceRow, ...overrides };
  const cols = Object.keys(merged);
  const placeholders = cols.map(() => '?').join(', ');
  const quotedCols = cols.map((c) => `"${c}"`).join(', ');
  const values = cols.map((c) => merged[c]) as Array<string | number | bigint | Buffer | null>;
  db.prepare(`INSERT INTO ${table} (${quotedCols}) VALUES (${placeholders})`).run(...values);
}

const TRACK_KEY_RE = /^track:([^:]+):/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Re-key a per-track plugin_data key (`track:<dbId>:…`) to the copy's id when its owner is in `idMap` (old → new DB
 * id). Any other key — panel-level state, a key whose track is not being copied — comes back unchanged.
 */
export function rekeyTrackKey(key: string, idMap: ReadonlyMap<string, string>): string {
  const owner = TRACK_KEY_RE.exec(key)?.[1];
  const newId = owner === undefined ? undefined : idMap.get(owner);
  return newId === undefined ? key : `track:${newId}:${key.slice(`track:${owner}:`.length)}`;
}

/**
 * Point every track id of `idMap` named INSIDE a plugin_data value at its copy: a value can name another track of the
 * same scene (a stem's `stem_parent`, a crossfade member's `partnerDbId`, …), and a copied scene must not point back
 * into its source. Only UUID-shaped ids are replaced (the DB ids), so a token replace cannot hit anything else.
 */
export function remapTrackIdsInValue(value: string, idMap: ReadonlyMap<string, string>): string {
  let out = value;
  for (const [from, to] of idMap) {
    if (UUID_RE.test(from) && out.includes(from)) out = out.split(from).join(to);
  }
  return out;
}

/**
 * Copy a source track's scene-scoped plugin_data into the destination scene,
 * re-keyed from the old DB id to the new one. This is where the panels store a
 * track's PROMPT (`track:<dbId>:prompt`), role hint, and — for drum/instrument
 * tracks — the sampler/kit selection. Without this the imported track shows a
 * blank prompt (and a disabled Create button) even though the engine + tracks
 * row copied fine. Keeps the copy a COMPLETE, reference-free instance.
 */
export function copyTrackSceneData(
  db: Db,
  projectId: string,
  sourceDbSceneId: string,
  destDbSceneId: string,
  sourceDbId: string,
  newDbId: string,
  now: string,
): void {
  const prefix = `track:${sourceDbId}:`;
  const newPrefix = `track:${newDbId}:`;
  const rows = db
    .prepare(
      `SELECT plugin_id, key, value FROM plugin_data
         WHERE scope = 'scene' AND scope_id = ? AND project_id = ? AND key LIKE ?`,
    )
    .all(sourceDbSceneId, projectId, `${prefix}%`) as Array<{ plugin_id: string; key: string; value: string }>;
  for (const row of rows) {
    const newKey = row.key.startsWith(prefix) ? newPrefix + row.key.slice(prefix.length) : row.key;
    db.prepare(
      `INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value, created_at, updated_at)
       VALUES (?, ?, ?, 'scene', ?, ?, ?, ?, ?)`,
    ).run(uuidv4(), row.plugin_id, projectId, destDbSceneId, newKey, row.value, now, now);
  }
}
