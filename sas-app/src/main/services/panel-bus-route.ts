/**
 * Panel-bus membership helpers shared by the host bus mixin and every
 * track-create path — S-027 (2026-09-26, Steve, D-018: "the sas-loops-plugin
 * needs a plugin bus similar to drums such that a compressor or any fx can be
 * applied").
 *
 * TWO JOBS
 * --------
 * 1. Loops ownership (H1). A loop is a `sample_tracks` row, not a `tracks`
 *    row, so the bus mixin's MIDI ownership query can never find one. The
 *    platform convention is already "every sample track in a scene belongs to
 *    the loops panel" (`scene-context.ts` synthesizes that plugin_id;
 *    `transition-designer-service.ts` maps `loops` to it). Project open NULLs
 *    `sample_tracks.engine_track_id` until the SampleTrackLoader re-links, so
 *    the live engine id is resolved by the stamped `sasTrackId`
 *    (`findLiveSampleEngineTrack`) — never by display name, and a failed track
 *    list is never read as "no loops" (the S-019 rule).
 *
 * 2. Route on create (H2, and the host half of gap G1). Every engine track
 *    create lands the track as a DIRECT child of the scene folder, and nothing
 *    re-read the bus when a track was born, so a new track sat outside an
 *    engaged bus (dry of its FX, not under its fader) until the next scene
 *    change. `routeTrackToEngagedPanelBus` joins it at birth. It NEVER engages
 *    a bus — auto-engage stays a read-side, active-scene decision
 *    (`getPanelBusState`) — and it never throws: the next `ensurePanelBus`
 *    routes the track anyway.
 *
 * Only ONE `sample` generator may exist: `sample_tracks` has no plugin_id
 * column, so two sample generators would contest the same rows exactly the
 * way the legacy NULL-owner `tracks` rows used to be contested (gap G2).
 */

import type Database from 'better-sqlite3';
import type { BridgeResult, PluginInfo, TrackInfo } from '../../audio-engine/bridge-interface';
import { findLiveSampleEngineTrack } from './sample-track-engine-link';
import { LOOPS_PLUGIN_ID } from './loops-plugin-id';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

/** The loops panel — owner, by convention, of every `sample_tracks` row (S-917: one pure home, re-exported here). */
export { LOOPS_PLUGIN_ID };

/** Scene-scoped plugin_data key of a panel's bus blob (mirrors bus.ts PANEL_BUS_KEY). */
const PANEL_BUS_BLOB_KEY = 'panelBus';

/** The host-derived bus id — `bus:<pluginId>:<sceneId>` (DB scene UUID). */
export function panelBusIdFor(pluginId: string, sceneId: string): string {
  return `bus:${pluginId}:${sceneId}`;
}

// ---------------------------------------------------------------------------
// H1: which engine tracks are the loops panel's in a scene
// ---------------------------------------------------------------------------

/** A `sample_tracks` row as the bus needs it. */
export interface SampleBusRow {
  id: string;
  engine_track_id: string | null;
}

/** The engine surface the sample-member lookup needs (structural, so tests stay light). */
export interface SampleBusMemberEngine {
  getTrackList(): Promise<BridgeResult<TrackInfo[]>>;
  getPluginList(trackId: string): Promise<BridgeResult<PluginInfo[]>>;
}

export interface SampleBusMembers {
  /** Live engine ids of the scene's loops (deduped, row order). */
  engineTrackIds: string[];
  /**
   * False when the engine track list could not be read. The ids are then the
   * STORED ones (possibly none, right after a project open NULLed them), and
   * the caller must not conclude "this scene has no loops".
   */
  listAvailable: boolean;
}

/** Every non-deleted loop row of one scene — project-scoped (CLAUDE.md rule), never `tracks`. */
export function readSceneSampleBusRows(
  db: Database.Database,
  projectId: string,
  sceneId: string
): SampleBusRow[] {
  return db
    .prepare(
      `SELECT id, engine_track_id FROM sample_tracks
        WHERE scene_id = ? AND project_id = ? AND binding_status != 'deleted'`
    )
    .all(sceneId, projectId) as SampleBusRow[];
}

/**
 * Resolve loop rows to their LIVE engine tracks with ONE track list.
 * `sasTrackId` first (the reopen case: the stored id is NULL but the
 * `.sasproj` brought the track back stamped), then the stored id when it is
 * live and unstamped (legacy). A row the engine genuinely lacks is skipped.
 * When the list cannot be read, falls back to the stored ids.
 */
export async function resolveSampleBusMembers(
  engine: SampleBusMemberEngine,
  rows: ReadonlyArray<SampleBusRow>
): Promise<SampleBusMembers> {
  const stored = (): string[] =>
    dedupe(rows.map((r: SampleBusRow) => r.engine_track_id).filter((v): v is string => !!v));
  if (rows.length === 0) return { engineTrackIds: [], listAvailable: true };

  let list: TrackInfo[] | null = null;
  try {
    const listed = await engine.getTrackList();
    list = listed.ok && listed.data ? listed.data : null;
  } catch {
    list = null;
  }
  if (!list) return { engineTrackIds: stored(), listAvailable: false };

  const ids: string[] = [];
  for (const row of rows) {
    const live = await findLiveSampleEngineTrack(engine, row.id, row.engine_track_id, list);
    if (live.status === 'found') ids.push(live.engineTrackId);
  }
  return { engineTrackIds: dedupe(ids), listAvailable: true };
}

function dedupe(ids: string[]): string[] {
  return [...new Set(ids)];
}

// ---------------------------------------------------------------------------
// H2: route a newborn track into its panel's engaged bus
// ---------------------------------------------------------------------------

/** The engine surface the route needs. */
export interface PanelBusRouteEngine {
  routePanelBusTrack(panelBusId: string, trackId: string): Promise<BridgeResult<unknown>>;
}

export interface PanelBusRouteTarget {
  /** Owning panel's plugin id (the bus is `bus:<pluginId>:<sceneId>`). */
  pluginId: string;
  projectId: string | null | undefined;
  /** DB scene UUID the track was created in. */
  sceneId: string | null | undefined;
  engineTrackId: string | null | undefined;
}

/**
 * - `routed`: the track now sits inside the bus folder.
 * - `no-bus`: the panel has no engaged bus in that scene (nothing to join).
 * - `skipped`: missing project/scene/track id.
 * - `failed`: the engine refused or threw (e.g. the folder is not realized
 *   yet); the next bus read routes it.
 */
export type PanelBusRouteOutcome = 'routed' | 'no-bus' | 'skipped' | 'failed';

/** True when `(pluginId, projectId, sceneId)` holds an engaged bus blob. */
export function hasEngagedPanelBus(
  db: Database.Database,
  pluginId: string,
  projectId: string,
  sceneId: string
): boolean {
  const row = db
    .prepare(
      `SELECT value FROM plugin_data
        WHERE plugin_id = ? AND project_id = ? AND scope = 'scene' AND scope_id = ? AND key = ?`
    )
    .get(pluginId, projectId, sceneId, PANEL_BUS_BLOB_KEY) as { value: string } | undefined;
  if (!row?.value) return false;
  try {
    const blob = JSON.parse(row.value) as { engaged?: unknown } | null;
    return blob?.engaged === true;
  } catch {
    return false;
  }
}

/**
 * Best-effort: join a just-created engine track to its panel's ENGAGED bus in
 * that scene. Never engages a bus, never throws, never fails the create.
 *
 * @param db optional; the app database is used when omitted.
 */
export async function routeTrackToEngagedPanelBus(
  engine: PanelBusRouteEngine,
  target: PanelBusRouteTarget,
  db?: Database.Database
): Promise<PanelBusRouteOutcome> {
  const { pluginId, projectId, sceneId, engineTrackId } = target;
  if (!pluginId || !projectId || !sceneId || !engineTrackId) return 'skipped';
  const busId = panelBusIdFor(pluginId, sceneId);
  try {
    let database: Database.Database;
    if (db) {
      database = db;
    } else {
      // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
      throw new LegacyDatabaseRetiredError('panel-bus-route: the music DB rows');
    }
    if (!hasEngagedPanelBus(database, pluginId, projectId, sceneId)) return 'no-bus';
    const result = await engine.routePanelBusTrack(busId, engineTrackId);
    if (result.ok) {
      console.log(`[PanelBusRoute] Routed new track ${engineTrackId} into ${busId}`);
      return 'routed';
    }
    console.warn(
      `[PanelBusRoute] Could not route new track ${engineTrackId} into ${busId} (the next bus read retries):`,
      result.error
    );
    return 'failed';
  } catch (err: unknown) {
    console.warn(
      `[PanelBusRoute] Route of new track ${engineTrackId} into ${busId} threw (the next bus read retries):`,
      err instanceof Error ? err.message : err
    );
    return 'failed';
  }
}

/** H2 for loops: a new loop track joins the scene's engaged loops bus. */
export function routeSampleTrackToLoopsBus(
  engine: PanelBusRouteEngine,
  target: Omit<PanelBusRouteTarget, 'pluginId'>,
  db?: Database.Database
): Promise<PanelBusRouteOutcome> {
  return routeTrackToEngagedPanelBus(engine, { ...target, pluginId: LOOPS_PLUGIN_ID }, db);
}
