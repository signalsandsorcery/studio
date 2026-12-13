/**
 * S-550 round 3 (the copy converter's arrangements, note §2.7): the PURE part of arrangement-store.ts. The arrangement
 * document rebuilt from its rows (the arrangement, instance, variant and layer rows plus the S-098 catch-all JSON
 * columns), through any row reader. arrangement-store.ts reads with its DB handle; the copy converter's stage A reads
 * the snapshot through its read-only store, so the copy's document is v1's own. No DB, no writer; behaviour unchanged.
 */
import {
  ARRANGEMENT_SCHEMA,
  asArrangementId,
  asInstanceId,
  asSceneId,
  asTrackId,
  asVariantId,
  type ArrangementDoc,
  type Instance,
  type LayerLane,
  type Treatment,
  type Variant,
} from '@signalsandsorcery/arranger-contract';

/** A row reader: the rows a SELECT returns (better-sqlite3's `prepare(sql).all(...)`, or the converter's store). */
export type RowSelect = <T>(sql: string, ...params: unknown[]) => T[];

export interface ArrangementRow {
  id: string;
  project_id: string;
  name: string;
  deleted_at: string | null;
  /** Migration 093 (S-098): the doc's keys the columns don't map, canonical JSON. */
  extra_json: string | null;
}

export interface InstanceRow {
  id: string;
  order_key: string;
  variant_id: string;
  label: string | null;
  color: string | null;
  /** Migration 093 (S-098): the instance's keys the columns don't map. */
  extra_json: string | null;
}

export interface VariantRow {
  id: string;
  scene_id: string;
  name: string | null;
  length_bars: number;
  new_layers: 'on' | 'off';
  in_library: number;
  /** Migration 093 (S-098): the variant's keys the columns (and its layer rows) don't map. */
  extra_json: string | null;
}

export interface LayerRow {
  variant_id: string;
  track_id: string;
  play: 'on' | 'off' | 'mask' | null;
  mask: string | null;
  fade_in_beats: number | null;
  fade_out_beats: number | null;
  gain_db: number | null;
  phase: 'host' | 'run' | null;
  /** Migration 091 (contract 0.4.0): the lane's loop-phase offset, qn. */
  phase_offset_beats: number | null;
  treatments_json: string | null;
  /** Migration 092 (S-098): every lane key the columns above don't map, canonical JSON. */
  lane_json: string | null;
}

/** The arrangement's document from its rows (null: none, or deleted). */
export function loadArrangementFrom(
  select: RowSelect,
  projectId: string,
  arrangementId: string
): ArrangementDoc | null {
  const row = select<ArrangementRow>(`SELECT id, project_id, name, deleted_at, extra_json FROM arrangements WHERE id = ? AND project_id = ?`, arrangementId, projectId)[0];
  if (!row || row.deleted_at !== null) return null;

  const instances: ArrangementDoc['instances'] = {};
  for (const r of select<InstanceRow>(
    `SELECT id, order_key, variant_id, label, color, extra_json FROM arrangement_instances
       WHERE arrangement_id = ? AND project_id = ?`,
    arrangementId,
    projectId
  )) {
    const instance: Instance = {
      id: asInstanceId(r.id),
      orderKey: r.order_key,
      variantId: asVariantId(r.variant_id),
    };
    if (r.label !== null) instance.label = r.label;
    if (r.color !== null) instance.color = r.color;
    instances[instance.id] = withExtras(instance, r.extra_json, INSTANCE_KEYS);
  }

  const variants: ArrangementDoc['variants'] = {};
  for (const r of select<VariantRow>(
    `SELECT id, scene_id, name, length_bars, new_layers, in_library, extra_json FROM arrangement_variants
       WHERE arrangement_id = ? AND project_id = ?`,
    arrangementId,
    projectId
  )) {
    const variant: Variant = {
      id: asVariantId(r.id),
      sceneId: asSceneId(r.scene_id),
      lengthBars: r.length_bars,
      newLayers: r.new_layers,
      layers: {},
    };
    if (r.name !== null) variant.name = r.name;
    if (r.in_library === 1) variant.inLibrary = true;
    variants[variant.id] = withExtras(variant, r.extra_json, VARIANT_KEYS);
  }

  for (const r of select<LayerRow>(
    `SELECT variant_id, track_id, play, mask, fade_in_beats, fade_out_beats, gain_db, phase, phase_offset_beats, treatments_json, lane_json
       FROM arrangement_variant_layers
       WHERE arrangement_id = ? AND project_id = ?`,
    arrangementId,
    projectId
  )) {
    const variant = variants[asVariantId(r.variant_id)];
    if (variant) variant.layers[asTrackId(r.track_id)] = rowToLane(r);
  }

  const doc: ArrangementDoc = {
    schema: ARRANGEMENT_SCHEMA,
    id: asArrangementId(row.id),
    projectId,
    name: row.name,
    instances,
    variants,
  };
  return withExtras(doc, row.extra_json, DOC_KEYS);
}

/** The LayerLane keys the layer columns map. */
export const LANE_KEYS: ReadonlySet<string> = new Set<keyof LayerLane>([
  'play',
  'fadeInBeats',
  'fadeOutBeats',
  'gainDb',
  'phase',
  'phaseOffsetBeats',
  'treatments',
]);
/** The Instance keys the instance columns map. */
export const INSTANCE_KEYS: ReadonlySet<string> = new Set<keyof Instance>(['id', 'orderKey', 'variantId', 'label', 'color']);
/** The Variant keys the variant columns (and its layer rows) map. */
export const VARIANT_KEYS: ReadonlySet<string> = new Set<keyof Variant>([
  'id',
  'sceneId',
  'name',
  'lengthBars',
  'newLayers',
  'inLibrary',
  'layers',
]);
/** The ArrangementDoc keys the arrangement row (and its child tables) map. */
export const DOC_KEYS: ReadonlySet<string> = new Set<keyof ArrangementDoc>([
  'schema',
  'id',
  'projectId',
  'name',
  'instances',
  'variants',
]);

/** `built` (from the columns) plus the stored keys the columns don't map. */
export function withExtras<T extends object>(built: T, json: string | null, mapped: ReadonlySet<string>): T {
  if (json === null) return built;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    console.warn('[ArrangementStore] unreadable extra JSON, ignored:', err);
    return built;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return built;
  const extras: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (!mapped.has(key)) extras[key] = v; // the columns are authoritative for theirs
  }
  return Object.assign(extras, built);
}

export function rowToLane(r: LayerRow): LayerLane {
  const lane: LayerLane = {};
  if (r.play === 'mask' && r.mask !== null) lane.play = { mask: r.mask };
  else if (r.play === 'on' || r.play === 'off') lane.play = r.play;
  if (r.fade_in_beats !== null) lane.fadeInBeats = r.fade_in_beats;
  if (r.fade_out_beats !== null) lane.fadeOutBeats = r.fade_out_beats;
  if (r.gain_db !== null) lane.gainDb = r.gain_db;
  if (r.phase !== null) lane.phase = r.phase;
  if (r.phase_offset_beats !== null) lane.phaseOffsetBeats = r.phase_offset_beats;
  if (r.treatments_json !== null) lane.treatments = JSON.parse(r.treatments_json) as Treatment[];
  return withExtras(lane, r.lane_json, LANE_KEYS);
}

