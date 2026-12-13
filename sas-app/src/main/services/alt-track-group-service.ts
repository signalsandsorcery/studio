/**
 * Alt-track group service — shared DB logic for grouping tracks as
 * ALTERNATIVES (Migration 080). Consumed by BOTH the PluginHost mixin
 * (plugin-host-mixins/alt-tracks.ts) and the `track_alternatives` agent tool
 * so the two mutation paths can never drift.
 *
 * A group is n tracks of ONE scene marked with a shared opaque
 * `alt_group_id` + a stable `alt_group_order`. Members are interchangeable
 * variants of the same part: never played simultaneously (the
 * alt-track-playback-service round-robins them per loop cycle on loop-a; the
 * arranger staggers them across the arrangement). Membership queries are
 * always scoped `alt_group_id + scene_id + project_id` — the id itself is
 * opaque and may repeat across scenes (scene duplication).
 *
 * UNITS (drum fills, 2026-08): members sharing one `alt_group_order` form a
 * UNIT — tracks that sound TOGETHER as one alternative (the kick + tom
 * layers of one drum fill). Rotation steps between DISTINCT orders (see
 * shared/alt-tracks/rotation.ts); a group therefore needs ≥2 UNITS to mean
 * anything, and it dissolves when a single distinct order remains. Groups
 * with unique orders (every pre-unit group) behave exactly as before.
 *
 * v1 rule: members must share one owning panel (`tracks.plugin_id`), so the
 * grouping UI stays inside a single plugin. Enforced here so the agent tool
 * honors it too, not just the host's ownership check.
 */

import type Database from 'better-sqlite3';
import { randomUUID } from 'crypto';

export type AltGroupErrorCode =
  | 'TOO_FEW_TRACKS'
  | 'TRACK_NOT_FOUND'
  | 'CROSS_PANEL'
  | 'SPANS_MULTIPLE_GROUPS'
  | 'UNIT_SPANS_ORDERS'
  | 'DUPLICATE_TRACK';

/**
 * One grouping input: a dbId (a 1-track unit — the classic alternatives
 * shape) or an array of dbIds forming a UNIT that sounds together as one
 * alternative (a multi-sound drum fill).
 */
export type AltUnitInput = string | readonly string[];

export class AltGroupError extends Error {
  constructor(
    public readonly code: AltGroupErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'AltGroupError';
  }
}

export interface AltGroupMember {
  /** tracks.id (DB UUID). */
  dbId: string;
  /** tracks.engine_track_id — null when the row is not engine-bound yet. */
  engineTrackId: string | null;
  /** Rotation/display order within the group (lowest plays first). */
  order: number;
  /** Persisted user-mute intent (tracks.muted) — excluded from rotation. */
  dbMuted: boolean;
  displayName: string;
}

export interface AltGroup {
  groupId: string;
  /** Sorted by `order` ascending. */
  members: AltGroupMember[];
}

interface MemberRow {
  id: string;
  scene_id: string | null;
  engine_track_id: string | null;
  display_name: string;
  plugin_id: string | null;
  alt_group_id: string | null;
  alt_group_order: number | null;
  muted: number | null;
}

/**
 * Group the given tracks (DB UUIDs, all in `sceneId`) as alternatives.
 * Each input is a dbId (1-track unit) or an array of dbIds (a UNIT that
 * sounds together as one alternative — every track in it gets the SAME
 * `alt_group_order`). Creates a fresh group when none of the inputs is
 * grouped (needs ≥2 units); extends the group when the inputs include
 * members of exactly ONE existing group (all-new units are appended in the
 * given order; a unit mixing new tracks with existing members of one order
 * GROWS that unit); rejects inputs spanning two distinct groups, a unit
 * spanning two existing orders, or a track appearing in two units. Returns
 * the group id.
 */
export function groupTracksAsAlternatives(
  db: Database.Database,
  projectId: string,
  sceneId: string,
  members: ReadonlyArray<AltUnitInput>
): string {
  // Normalize inputs to units. Bare-string duplicates dedupe silently (the
  // legacy flat-path behavior); any other collision is a real conflict.
  const units: string[][] = [];
  const seenString = new Set<string>();
  const seenAll = new Set<string>();
  for (const input of members) {
    if (typeof input === 'string') {
      if (seenString.has(input)) continue;
      if (seenAll.has(input)) {
        throw new AltGroupError(
          'DUPLICATE_TRACK',
          `Track "${input}" appears in more than one unit`
        );
      }
      seenString.add(input);
      seenAll.add(input);
      units.push([input]);
    } else {
      const ids = [...new Set(input)];
      if (ids.length === 0) continue;
      for (const id of ids) {
        if (seenAll.has(id)) {
          throw new AltGroupError(
            'DUPLICATE_TRACK',
            `Track "${id}" appears in more than one unit`
          );
        }
        seenAll.add(id);
      }
      units.push(ids);
    }
  }
  if (units.length === 0) {
    throw new AltGroupError('TOO_FEW_TRACKS', 'An alternatives group needs at least 2 units');
  }

  const stmt = db.prepare(
    `SELECT id, scene_id, engine_track_id, display_name, plugin_id, alt_group_id, alt_group_order, muted
     FROM tracks WHERE id = ? AND scene_id = ? AND project_id = ?`
  );
  const rowById = new Map<string, MemberRow>();
  for (const unit of units) {
    for (const dbId of unit) {
      const row = stmt.get(dbId, sceneId, projectId) as MemberRow | undefined;
      if (!row) {
        throw new AltGroupError(
          'TRACK_NOT_FOUND',
          `Track "${dbId}" not found in this scene — alternatives must all live in one scene`
        );
      }
      rowById.set(dbId, row);
    }
  }
  const rows = [...rowById.values()];

  const panels = new Set(rows.map((r) => r.plugin_id ?? ''));
  if (panels.size > 1) {
    throw new AltGroupError(
      'CROSS_PANEL',
      'Alternatives must belong to the same panel (v1 groups are same-panel only)'
    );
  }

  const existingGroups = new Set(
    rows.map((r) => r.alt_group_id).filter((g): g is string => g !== null)
  );
  if (existingGroups.size > 1) {
    throw new AltGroupError(
      'SPANS_MULTIPLE_GROUPS',
      'Tracks span two existing alternatives groups — remove members from one group first'
    );
  }
  if (existingGroups.size === 0 && units.length < 2) {
    throw new AltGroupError('TOO_FEW_TRACKS', 'An alternatives group needs at least 2 units');
  }

  const groupId = existingGroups.size === 1 ? [...existingGroups][0] : randomUUID();

  // Existing members keep their order; all-new units are appended in input
  // order; a unit containing existing members of exactly one order grows
  // that unit (its new tracks adopt the order).
  const maxOrderRow = db
    .prepare(
      `SELECT MAX(alt_group_order) AS max_order FROM tracks
       WHERE alt_group_id = ? AND scene_id = ? AND project_id = ?`
    )
    .get(groupId, sceneId, projectId) as { max_order: number | null };
  let nextOrder = (maxOrderRow.max_order ?? -1) + 1;

  // Validate + plan every write BEFORE touching a row (no partial groups).
  const planned: Array<{ dbId: string; order: number }> = [];
  for (const unit of units) {
    const unitRows = unit.map((dbId) => rowById.get(dbId)!);
    const unitOrders = new Set(
      unitRows
        .filter((r) => r.alt_group_id === groupId && r.alt_group_order !== null)
        .map((r) => r.alt_group_order as number)
    );
    if (unitOrders.size > 1) {
      throw new AltGroupError(
        'UNIT_SPANS_ORDERS',
        'A unit mixes members of two existing alternatives — split them first'
      );
    }
    const order = unitOrders.size === 1 ? [...unitOrders][0] : nextOrder++;
    for (const row of unitRows) {
      if (row.alt_group_id === groupId && row.alt_group_order !== null) continue;
      planned.push({ dbId: row.id, order });
    }
  }

  const update = db.prepare(
    `UPDATE tracks SET alt_group_id = ?, alt_group_order = ?, updated_at = datetime('now')
     WHERE id = ? AND project_id = ?`
  );
  for (const write of planned) {
    update.run(groupId, write.order, write.dbId, projectId);
  }

  return groupId;
}

/**
 * A member whose alt columns were cleared by removeTrackFromAltGroup. Callers
 * un-mute these in the engine (unless DB-muted): a track that stops being an
 * alternative plays with the full mix again.
 */
export interface ClearedAltMember {
  dbId: string;
  engineTrackId: string | null;
  dbMuted: boolean;
}

/** Shared dissolve step: when ≤1 DISTINCT order remains in the group, the
 * group means nothing (nothing to rotate) — clear every remaining member.
 * Degenerates to the old "one member remains" rule for unique-order groups. */
function dissolveIfSingleUnit(
  db: Database.Database,
  projectId: string,
  groupId: string,
  sceneId: string | null,
  clear: Database.Statement,
  cleared: ClearedAltMember[]
): string | null {
  const remaining = db
    .prepare(
      `SELECT id, engine_track_id, muted, alt_group_order FROM tracks
       WHERE alt_group_id = ? AND scene_id = ? AND project_id = ?`
    )
    .all(groupId, sceneId, projectId) as Array<{
    id: string;
    engine_track_id: string | null;
    muted: number | null;
    alt_group_order: number | null;
  }>;
  if (remaining.length === 0) return null;
  const distinctOrders = new Set(remaining.map((r) => r.alt_group_order ?? 0));
  if (distinctOrders.size > 1) return null;
  for (const r of remaining) {
    cleared.push({
      dbId: r.id,
      engineTrackId: r.engine_track_id,
      dbMuted: (r.muted ?? 0) === 1,
    });
    clear.run(r.id, projectId);
  }
  return groupId;
}

/**
 * Remove one track (DB UUID) from its alternatives group. If a single
 * DISTINCT ORDER remains afterwards, the group dissolves (one unit is not a
 * group — nothing rotates) and every remaining member is cleared too. No-op
 * when the track is not grouped.
 */
export function removeTrackFromAltGroup(
  db: Database.Database,
  projectId: string,
  dbId: string
): { removed: boolean; dissolvedGroupId: string | null; cleared: ClearedAltMember[] } {
  const row = db
    .prepare(
      `SELECT id, scene_id, engine_track_id, alt_group_id, muted
       FROM tracks WHERE id = ? AND project_id = ?`
    )
    .get(dbId, projectId) as
    | Pick<MemberRow, 'id' | 'scene_id' | 'engine_track_id' | 'alt_group_id' | 'muted'>
    | undefined;
  if (!row) {
    throw new AltGroupError('TRACK_NOT_FOUND', `Track "${dbId}" not found`);
  }
  if (!row.alt_group_id) {
    return { removed: false, dissolvedGroupId: null, cleared: [] };
  }

  const clear = db.prepare(
    `UPDATE tracks SET alt_group_id = NULL, alt_group_order = NULL, updated_at = datetime('now')
     WHERE id = ? AND project_id = ?`
  );
  const cleared: ClearedAltMember[] = [
    { dbId: row.id, engineTrackId: row.engine_track_id, dbMuted: (row.muted ?? 0) === 1 },
  ];
  clear.run(row.id, projectId);

  const dissolvedGroupId = dissolveIfSingleUnit(
    db,
    projectId,
    row.alt_group_id,
    row.scene_id,
    clear,
    cleared
  );
  return { removed: true, dissolvedGroupId, cleared };
}

/**
 * Remove one WHOLE UNIT (every member sharing the given track's
 * `alt_group_order`) from its alternatives group — how a drum fill leaves
 * the rotation as one piece. Applies the same single-distinct-order dissolve
 * rule afterwards. No-op when the track is not grouped.
 */
export function removeUnitFromAltGroup(
  db: Database.Database,
  projectId: string,
  dbId: string
): { removed: boolean; dissolvedGroupId: string | null; cleared: ClearedAltMember[] } {
  const row = db
    .prepare(
      `SELECT id, scene_id, engine_track_id, alt_group_id, alt_group_order, muted
       FROM tracks WHERE id = ? AND project_id = ?`
    )
    .get(dbId, projectId) as
    | Pick<
        MemberRow,
        'id' | 'scene_id' | 'engine_track_id' | 'alt_group_id' | 'alt_group_order' | 'muted'
      >
    | undefined;
  if (!row) {
    throw new AltGroupError('TRACK_NOT_FOUND', `Track "${dbId}" not found`);
  }
  if (!row.alt_group_id) {
    return { removed: false, dissolvedGroupId: null, cleared: [] };
  }

  const clear = db.prepare(
    `UPDATE tracks SET alt_group_id = NULL, alt_group_order = NULL, updated_at = datetime('now')
     WHERE id = ? AND project_id = ?`
  );
  const unitRows = db
    .prepare(
      `SELECT id, engine_track_id, muted FROM tracks
       WHERE alt_group_id = ? AND scene_id = ? AND project_id = ? AND alt_group_order IS ?`
    )
    .all(row.alt_group_id, row.scene_id, projectId, row.alt_group_order) as Array<{
    id: string;
    engine_track_id: string | null;
    muted: number | null;
  }>;
  const cleared: ClearedAltMember[] = [];
  for (const r of unitRows) {
    cleared.push({
      dbId: r.id,
      engineTrackId: r.engine_track_id,
      dbMuted: (r.muted ?? 0) === 1,
    });
    clear.run(r.id, projectId);
  }

  const dissolvedGroupId = dissolveIfSingleUnit(
    db,
    projectId,
    row.alt_group_id,
    row.scene_id,
    clear,
    cleared
  );
  return { removed: true, dissolvedGroupId, cleared };
}

/**
 * All alt groups of one scene, members sorted by order. Singleton remainders
 * (possible mid-edit) are included — rotation treats them as always-active.
 */
export function loadAltGroupsForScene(
  db: Database.Database,
  projectId: string,
  sceneId: string
): AltGroup[] {
  const rows = db
    .prepare(
      `SELECT id, engine_track_id, display_name, alt_group_id, alt_group_order, muted
       FROM tracks
       WHERE project_id = ? AND scene_id = ? AND alt_group_id IS NOT NULL
       ORDER BY alt_group_id ASC, alt_group_order ASC, created_at ASC`
    )
    .all(projectId, sceneId) as Array<{
    id: string;
    engine_track_id: string | null;
    display_name: string;
    alt_group_id: string;
    alt_group_order: number | null;
    muted: number | null;
  }>;

  const byGroup = new Map<string, AltGroupMember[]>();
  for (const row of rows) {
    const members = byGroup.get(row.alt_group_id) ?? [];
    members.push({
      dbId: row.id,
      engineTrackId: row.engine_track_id,
      order: row.alt_group_order ?? 0,
      dbMuted: (row.muted ?? 0) === 1,
      displayName: row.display_name,
    });
    byGroup.set(row.alt_group_id, members);
  }
  return [...byGroup.entries()].map(([groupId, members]) => ({ groupId, members }));
}
