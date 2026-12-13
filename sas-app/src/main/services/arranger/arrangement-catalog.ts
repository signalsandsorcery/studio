/**
 * The contract's SceneCatalog, built from the composition DB (S-055): the
 * scenes an arrangement can place and every layer it can arrange, keyed by
 * stable DB uuids — never display names.
 *
 *  - Scenes: every non-transition scene of the project, in scene-list order
 *    (the palette order and the "Start arrangement" order), with its loop
 *    length and meter.
 *  - Tracks: every layer the arranger can play — the same set the
 *    StemResolver resolves and ArrangementPrep renders (engine-bound synth
 *    tracks, then engine-bound sample tracks), in lane order within each home
 *    scene. `panelId` names the owning panel (its bus is
 *    `${homeSceneId}|${panelId}`); sample tracks belong to the loops panel.
 *  - Audio tracks (audio_tracks: the stems panel, recordings, voices; S-063b)
 *    are layers too, owned by their panel (`plugin_id`), after the samples.
 *  - Alternatives groups (S-319, contract 0.11.0): a synth track's `alt_group_id` / `alt_group_order`
 *    (migration 080) become `altGroupId` / `altOrder` — absent when untagged, so a catalog without
 *    groups is byte-identical to before. One unit (take) of a group plays per instance of its scene.
 *    Sample and audio tracks have no groups.
 *  - `edgeRenders: 'exit-only'` on every AUDIO layer (sample and audio tracks; S-093):
 *    an audio loop can't be rendered "from a loop position" — whatever
 *    sounds before the entry beat is baked into the recording (a trimmed
 *    clip starts mid-sound, its ghost tails included), so its ENTRIES stay
 *    J14 (contract EDGES.md). Its EXITS are exact: the recording to the exit,
 *    then its insert FX ringing out. MIDI layers render every edge.
 *
 * Every query is project-scoped.
 */
import type Database from 'better-sqlite3';
import {
  asSceneId,
  asTrackId,
  type CatalogScene,
  type CatalogTrack,
  type SceneCatalog,
  type SceneId,
} from '@signalsandsorcery/arranger-contract';

import { DEFAULT_TIME_SIGNATURE } from '../../../shared/utils/time-signature';
import { ENGINE_BOUND_TRACK_SQL, hasAudioTracksTable } from '../engine-bound-track';
import { LOOPS_PLUGIN_ID } from '../panel-bus-route';
import { loadMixAssetTags } from './mix-asset-tags';

interface SceneRow {
  id: string;
  name: string | null;
  display_name: string | null;
  position: number | null;
  length_bars: number;
  time_signature: string | null;
}

interface TrackRow {
  id: string;
  scene_id: string;
  display_name: string;
  role: string | null;
  plugin_id: string | null;
  alt_group_id: string | null;
  alt_group_order: number | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A scene's label: its display name; else a legacy human `name`; else "Scene N"
 * by position — the composition's own fallback. `name` normally holds the
 * scene's uuid (the standard pattern), which is never a label (S-099: a new
 * project's default scene showed "A1 0e8581fe-…" in the arranger).
 */
function sceneLabel(s: SceneRow): string {
  if (s.display_name) return s.display_name;
  if (s.name && s.name !== s.id && !UUID.test(s.name)) return s.name;
  return `Scene ${(s.position ?? 0) + 1}`;
}

export function buildSceneCatalog(db: Database.Database, projectId: string): SceneCatalog {
  const sceneRows = db
    .prepare(
      `SELECT id, name, display_name, position, length_bars, time_signature
       FROM loop_sections
       WHERE project_id = ? AND (scene_type IS NULL OR scene_type = 'scene')
       ORDER BY position, id`
    )
    .all(projectId) as SceneRow[];

  const scenes: CatalogScene[] = sceneRows.map(
    (s: SceneRow): CatalogScene => ({
      id: asSceneId(s.id),
      name: sceneLabel(s),
      loopBars: s.length_bars,
      meter: s.time_signature || DEFAULT_TIME_SIGNATURE,
    })
  );

  const synthStmt = db.prepare(
    `SELECT id, scene_id, display_name, role, plugin_id, alt_group_id, alt_group_order
     FROM tracks
     WHERE project_id = ? AND scene_id = ? AND ${ENGINE_BOUND_TRACK_SQL}
     ORDER BY track_index ASC, id ASC`
  );
  const sampleStmt = db.prepare(
    `SELECT id, scene_id, display_name, NULL AS role, ? AS plugin_id, NULL AS alt_group_id, NULL AS alt_group_order
     FROM sample_tracks
     WHERE project_id = ? AND scene_id = ? AND ${ENGINE_BOUND_TRACK_SQL}
       AND binding_status != 'deleted'
     ORDER BY created_at ASC, id ASC`
  );

  const audioStmt = hasAudioTracksTable(db)
    ? db.prepare(
        `SELECT id, scene_id, display_name, NULL AS role, plugin_id, NULL AS alt_group_id, NULL AS alt_group_order
         FROM audio_tracks
         WHERE project_id = ? AND scene_id = ? AND ${ENGINE_BOUND_TRACK_SQL}
           AND binding_status != 'deleted' AND transition_id IS NULL
         ORDER BY created_at ASC, id ASC`
      )
    : null;

  const tracks: CatalogTrack[] = [];
  for (const scene of sceneRows) {
    const audio = new Set<string>();
    const samples = sampleStmt.all(LOOPS_PLUGIN_ID, projectId, scene.id) as TrackRow[];
    const audioRows = (audioStmt ? audioStmt.all(projectId, scene.id) : []) as TrackRow[];
    for (const s of [...samples, ...audioRows]) audio.add(s.id);
    const rows = [...(synthStmt.all(projectId, scene.id) as TrackRow[]), ...samples, ...audioRows];
    // Mix-assets palette stems (contract 0.3.0): the editor offers them as
    // placeable asset hits / risers / shots.
    const assetTags = loadMixAssetTags(db, projectId, scene.id);
    for (const t of rows) {
      const assetKind = assetTags.get(t.id)?.kind;
      tracks.push({
        id: asTrackId(t.id),
        homeSceneId: asSceneId(t.scene_id),
        panelId: t.plugin_id,
        role: t.role,
        name: t.display_name,
        ...(assetKind ? { assetKind } : {}),
        ...(audio.has(t.id) ? { edgeRenders: 'exit-only' as const } : {}),
        ...(t.alt_group_id ? { altGroupId: t.alt_group_id, ...(t.alt_group_order !== null ? { altOrder: t.alt_group_order } : {}) } : {}),
      });
    }
  }
  return { scenes, tracks };
}

/**
 * "Start arrangement" order (plan §1.3): the old performance stack's order
 * (repeats expanded) when the project has one, else null (= scene-list order).
 * Scenes the stack names but the catalog lacks are skipped by `seedOps`.
 */
export function seedSceneOrder(db: Database.Database, projectId: string): SceneId[] | null {
  let rows: Array<{ scene_id: string; repeat_count: number }>;
  try {
    rows = db
      .prepare(
        `SELECT n.scene_id AS scene_id, COALESCE(n.repeat_count, 1) AS repeat_count
         FROM performance_nodes n
         JOIN performance_stacks s ON n.stack_id = s.id
         WHERE s.project_id = ? AND n.scene_id IS NOT NULL
         ORDER BY n.position`
      )
      .all(projectId) as Array<{ scene_id: string; repeat_count: number }>;
  } catch {
    return null; // stack tables absent (retired schemas / minimal DBs)
  }
  if (rows.length === 0) return null;
  const order: SceneId[] = [];
  for (const row of rows) {
    for (let i = 0; i < Math.max(1, row.repeat_count); i++) order.push(asSceneId(row.scene_id));
  }
  return order;
}
