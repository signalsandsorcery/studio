/**
 * The arrangement store (S-055, plan §1.3): `ArrangementDoc` ⇄ the migration
 * 088 tables. The document is what the contract's ops engine, lowering and
 * sync exchange; the rows are how the desktop keeps it — cheap partial writes
 * and queries ("which variants use track X?").
 *
 * - `loadArrangement` rebuilds a doc from its rows (deep-equal to what was
 *   written: optional fields absent, not undefined/null).
 * - `writeArrangement` writes the DIFF between two docs of one arrangement,
 *   so an op batch touches only the instances / variants / layers it changed.
 *   `before === null` creates (or restores a soft-deleted row), `after ===
 *   null` soft-deletes: the arrangement row stays with `deleted_at`, so its
 *   op log and a later undo keep working. Nothing arranged is removed by a
 *   composition change — only by an explicit op.
 *
 * Not transactional itself — the ArrangementWorkspace wraps every write and
 * its op-log row in one transaction. Every statement is project-scoped.
 */
import type Database from 'better-sqlite3';
import { type ArrangementDoc, type LayerLane, type Variant } from '@signalsandsorcery/arranger-contract';
import { markMuteSplit } from './compose-mute-split-marker';
// S-550 round 3: the rows → document rebuild is pure (arrangement-doc-rows.ts); the store reads through its handle.
import { DOC_KEYS, INSTANCE_KEYS, LANE_KEYS, VARIANT_KEYS, loadArrangementFrom, type LayerRow } from './arrangement-doc-rows';

export interface ArrangementSummary {
  id: string;
  name: string;
  instanceCount: number;
  createdAt: string;
  updatedAt: string;
}

/** The project's live (not deleted) arrangements, oldest first. */
export function listArrangements(db: Database.Database, projectId: string): ArrangementSummary[] {
  return (
    db
      .prepare(
        `SELECT a.id, a.name, a.created_at, a.updated_at,
                (SELECT COUNT(*) FROM arrangement_instances i
                 WHERE i.arrangement_id = a.id AND i.project_id = a.project_id) AS instance_count
         FROM arrangements a
         WHERE a.project_id = ? AND a.deleted_at IS NULL
         ORDER BY a.created_at, a.rowid`
      )
      .all(projectId) as Array<{ id: string; name: string; created_at: string; updated_at: string; instance_count: number }>
  ).map((r) => ({
    id: r.id,
    name: r.name,
    instanceCount: r.instance_count,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

/**
 * S-105 (Steve, D-051): the project's ONE arrangement — the most recently updated live one (a project
 * holding more, from before S-105, keeps the others untouched and unused). Null when it has none.
 */
export function projectArrangementIdOf(db: Database.Database, projectId: string): string | null {
  const newest = [...listArrangements(db, projectId)].sort((a: ArrangementSummary, b: ArrangementSummary): number =>
    a.updatedAt !== b.updatedAt ? (a.updatedAt < b.updatedAt ? 1 : -1) : a.createdAt !== b.createdAt ? (a.createdAt < b.createdAt ? 1 : -1) : a.id < b.id ? 1 : -1
  )[0];
  return newest?.id ?? null;
}

/** One live arrangement as a document, or null (absent, deleted, or another project's). */
export function loadArrangement(
  db: Database.Database,
  projectId: string,
  arrangementId: string
): ArrangementDoc | null {
  return loadArrangementFrom(<T,>(sql: string, ...params: unknown[]): T[] => db.prepare(sql).all(...params) as T[], projectId, arrangementId);
}

// ---------------------------------------------------------------------------
// Forward compatibility (S-098, migrations 092 / 093)
//
// Each table maps the fields it knows to columns. Every OTHER key of the
// object it stores — a field a newer contract added — rides a catch-all JSON
// column (`lane_json` on layers, `extra_json` on the arrangement, instance
// and variant rows), so the store never drops one silently (as it did
// phaseOffsetBeats before migration 091). The columns stay authoritative for
// their own keys.
// ---------------------------------------------------------------------------

/** The keys of `value` the columns don't map, as canonical JSON; null when there are none. */
function extrasJson(value: object, mapped: ReadonlySet<string>): string | null {
  const extras: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value) as Array<[string, unknown]>) {
    if (!mapped.has(key) && v !== undefined) extras[key] = v;
  }
  return Object.keys(extras).length > 0 ? canonical(extras) : null;
}

function laneColumns(lane: LayerLane): Omit<LayerRow, 'variant_id' | 'track_id'> {
  const play = lane.play;
  return {
    play: play === undefined ? null : typeof play === 'string' ? play : 'mask',
    mask: play !== undefined && typeof play !== 'string' ? play.mask : null,
    fade_in_beats: lane.fadeInBeats ?? null,
    fade_out_beats: lane.fadeOutBeats ?? null,
    gain_db: lane.gainDb ?? null,
    phase: lane.phase ?? null,
    phase_offset_beats: lane.phaseOffsetBeats ?? null,
    treatments_json: lane.treatments !== undefined ? JSON.stringify(lane.treatments) : null,
    lane_json: extrasJson(lane, LANE_KEYS),
  };
}

/** Key-order-independent JSON of the plain values a doc holds. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]: [string, unknown]): boolean => v !== undefined)
      .sort(([a]: [string, unknown], [b]: [string, unknown]): number => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]: [string, unknown]): string => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

/** Structural equality for the plain-JSON values a doc holds. */
function same(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}

/** A variant's own fields (everything but its layers, keys a newer contract added included). */
function variantFields(v: Variant): Partial<Variant> {
  const fields: Partial<Variant> = { ...v };
  delete fields.layers;
  if (!fields.inLibrary) delete fields.inLibrary; // false ≡ absent (the column is 0 either way)
  return fields;
}

/**
 * Write the difference between two states of ONE arrangement. `before` is
 * what the rows hold now (null = no live arrangement); `after` what they must
 * hold (null = delete). The arrangement's project is `projectId` — writing a
 * doc of another project, or reusing another project's arrangement id, throws.
 */
export function writeArrangement(
  db: Database.Database,
  projectId: string,
  before: ArrangementDoc | null,
  after: ArrangementDoc | null
): void {
  const id = (after ?? before)?.id;
  if (!id) return;
  if (after && after.projectId !== projectId) {
    throw new Error(`arrangement ${id} belongs to project ${after.projectId}, not ${projectId}`);
  }

  if (!after) {
    db.prepare(
      `UPDATE arrangements SET deleted_at = datetime('now'), updated_at = datetime('now')
       WHERE id = ? AND project_id = ?`
    ).run(id, projectId);
    // Children go; the row (and the op log) stay for undo. Variant rows take
    // their layers with them (FK cascade).
    db.prepare(`DELETE FROM arrangement_instances WHERE arrangement_id = ? AND project_id = ?`).run(id, projectId);
    db.prepare(`DELETE FROM arrangement_variants WHERE arrangement_id = ? AND project_id = ?`).run(id, projectId);
    return;
  }

  if (!before) {
    const existing = db
      .prepare(`SELECT project_id FROM arrangements WHERE id = ?`)
      .get(id) as { project_id: string } | undefined;
    if (existing && existing.project_id !== projectId) {
      throw new Error(`arrangement id ${id} is already used by another project`);
    }
    // S-210 (D-090): born after the switch-over — mute / solo are per view from the start.
    if (!existing) markMuteSplit(db, projectId, id, [], 'created');
    db.prepare(
      `INSERT INTO arrangements (id, project_id, name, schema_version, extra_json)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name, extra_json = excluded.extra_json, deleted_at = NULL, updated_at = datetime('now')`
    ).run(id, projectId, after.name, after.schema, extrasJson(after, DOC_KEYS));
    // A restored row starts from no children.
    db.prepare(`DELETE FROM arrangement_instances WHERE arrangement_id = ? AND project_id = ?`).run(id, projectId);
    db.prepare(`DELETE FROM arrangement_variants WHERE arrangement_id = ? AND project_id = ?`).run(id, projectId);
  } else {
    db.prepare(
      `UPDATE arrangements SET name = ?, extra_json = ?, updated_at = datetime('now') WHERE id = ? AND project_id = ?`
    ).run(after.name, extrasJson(after, DOC_KEYS), id, projectId);
  }

  const prevInstances = before?.instances ?? {};
  const prevVariants = before?.variants ?? {};

  // Variants first (instances point at them), deletions of variants last.
  const upsertVariant = db.prepare(
    `INSERT INTO arrangement_variants (arrangement_id, id, project_id, scene_id, name, length_bars, new_layers, in_library, extra_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(arrangement_id, id) DO UPDATE SET
       scene_id = excluded.scene_id, name = excluded.name, length_bars = excluded.length_bars,
       new_layers = excluded.new_layers, in_library = excluded.in_library, extra_json = excluded.extra_json`
  );
  const upsertLayer = db.prepare(
    `INSERT INTO arrangement_variant_layers (arrangement_id, variant_id, project_id, track_id,
       play, mask, fade_in_beats, fade_out_beats, gain_db, phase, phase_offset_beats, treatments_json, lane_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(arrangement_id, variant_id, track_id) DO UPDATE SET
       play = excluded.play, mask = excluded.mask, fade_in_beats = excluded.fade_in_beats,
       fade_out_beats = excluded.fade_out_beats, gain_db = excluded.gain_db, phase = excluded.phase,
       phase_offset_beats = excluded.phase_offset_beats, treatments_json = excluded.treatments_json,
       lane_json = excluded.lane_json`
  );
  const deleteLayer = db.prepare(
    `DELETE FROM arrangement_variant_layers
     WHERE arrangement_id = ? AND variant_id = ? AND track_id = ? AND project_id = ?`
  );
  for (const variant of Object.values(after.variants)) {
    const prev = prevVariants[variant.id];
    const layers = variant.layers;
    if (!prev || !same(variantFields(variant), variantFields(prev))) {
      upsertVariant.run(
        id, variant.id, projectId, variant.sceneId, variant.name ?? null,
        variant.lengthBars, variant.newLayers, variant.inLibrary ? 1 : 0, extrasJson(variant, VARIANT_KEYS)
      );
    }
    const prevLayers = prev?.layers ?? {};
    for (const [trackId, lane] of Object.entries(layers) as Array<[string, LayerLane]>) {
      const prevLane = (prevLayers as Record<string, LayerLane>)[trackId];
      if (prevLane && same(prevLane, lane)) continue;
      const c = laneColumns(lane);
      upsertLayer.run(
        id, variant.id, projectId, trackId,
        c.play, c.mask, c.fade_in_beats, c.fade_out_beats, c.gain_db, c.phase, c.phase_offset_beats, c.treatments_json,
        c.lane_json
      );
    }
    for (const trackId of Object.keys(prevLayers)) {
      if (!(trackId in layers)) deleteLayer.run(id, variant.id, trackId, projectId);
    }
  }

  const upsertInstance = db.prepare(
    `INSERT INTO arrangement_instances (arrangement_id, id, project_id, order_key, variant_id, label, color, extra_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(arrangement_id, id) DO UPDATE SET
       order_key = excluded.order_key, variant_id = excluded.variant_id,
       label = excluded.label, color = excluded.color, extra_json = excluded.extra_json`
  );
  for (const instance of Object.values(after.instances)) {
    if (same(prevInstances[instance.id], instance)) continue;
    upsertInstance.run(
      id, instance.id, projectId, instance.orderKey, instance.variantId,
      instance.label ?? null, instance.color ?? null, extrasJson(instance, INSTANCE_KEYS)
    );
  }
  const deleteInstance = db.prepare(
    `DELETE FROM arrangement_instances WHERE arrangement_id = ? AND id = ? AND project_id = ?`
  );
  for (const instanceId of Object.keys(prevInstances)) {
    if (!(instanceId in after.instances)) deleteInstance.run(id, instanceId, projectId);
  }
  const deleteVariant = db.prepare(
    `DELETE FROM arrangement_variants WHERE arrangement_id = ? AND id = ? AND project_id = ?`
  );
  for (const variantId of Object.keys(prevVariants)) {
    if (!(variantId in after.variants)) deleteVariant.run(id, variantId, projectId);
  }
}
