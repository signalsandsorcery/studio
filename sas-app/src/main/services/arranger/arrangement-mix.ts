/**
 * The arrangement's MIX, read from the composition DB (S-059, plan §4.2 "one
 * mix, two players"): every layer's fader and pan, and every engaged panel
 * bus's volume and FX chain. One truth — the same DB fields and panelBus blobs
 * compose mode uses — so both Edits always agree on LEVELS, pan and effects.
 *
 * Mute / solo are per view (S-210, D-090 — superseding S-167's union and
 * D-088): the arrangement's audible set is its own row M / S (the doc's
 * trackStates) ONLY. A Compose track mute, Compose solo or Compose panel-bus
 * mute never silences an arrangement track or bus (`layerSilenced` is the
 * arranger row's silence; buses are never muted). `composerSilence` remains
 * solely as the one-time switch-over's input (compose-mute-split.ts).
 *
 * S-374 (D-166): a scene's LEVEL (scene-level-store.ts) rides the same mix. It is folded where the
 * scene editor applies it — AFTER the panel buses (the scene folder sums them): into each of the
 * scene's bus volumes and each UNBUSSED layer's fader, never into lane gain, so a bus compressor
 * sees the same input in both players. `faderDb` / `volumeDb` stay the raw composer values (the
 * live sync compares them with the composer's); `layerFaderOutDb` / `busVolumeOutDb` are what the
 * engine plays. A guest layer follows its HOME scene's level, like its home bus. 0 dB adds nothing:
 * a plan without levels is bit-identical to before.
 *
 * Keys follow the spec's conventions: trackKey `${sceneId}|${trackId}`,
 * busKey `${sceneId}|${pluginId}`. A layer routes to its HOME bus (D18) when
 * that (scene, panel) bus is engaged, otherwise it is unbussed.
 *
 * Every query is project-scoped.
 */
import type Database from 'better-sqlite3';
import type { SceneCatalog } from '@signalsandsorcery/arranger-contract';
import type { ComposerSilenceReason } from '../../../shared/types/arrangement-editor.types';

import type { ArrangementBusFxPlan } from '../../../audio-engine/arrangement-types';
import { trackFaderDb } from '../../../shared/utils/anchor-mix-math';
import { LOOPS_PLUGIN_ID } from '../panel-bus-route';
import { hasAudioTracksTable } from '../engine-bound-track';
import { hostMixOf, type PluginHostMix } from '../plugin-host-mix';
import { readSceneLevelDb, readSceneLevels } from '../scene-level-store';

export interface LayerMix {
  trackId: string;
  sceneId: string;
  trackKey: string;
  engineTrackId: string | null;
  /** The owning panel (plugin) — its bus is `${sceneId}|${panelId}`. */
  panelId: string | null;
  /** The layer's HOME bus when engaged, else null (unbussed). */
  busKey: string | null;
  faderDb: number;
  pan: number;
  /** S-374: the HOME scene's level (dB; absent = 0) — played on the fader only when the layer is unbussed. */
  sceneLevelDb?: number;
  /**
   * The ARRANGER's own row mute / solo (contract 0.8.0 `trackStates`: audible = !muted &&
   * (!anySolo || soloed)) silences this layer — set by the playback service from the doc. Since
   * S-210 (D-090) it is the ONLY mute the arrangement knows: the composer's mute / solo is Compose's.
   */
  arrangerSilent?: boolean;
  /**
   * The layer's treatment companion track in the built plan (S-063b), which
   * shares its fader, pan and mute; set by the playback service, absent when
   * the layer has no placed treatments.
   */
  companionTrackKey?: string;
}

/** What the engine gets for a layer's mute: the arranger row's own silence (S-210, D-090). */
export function layerSilenced(layer: Pick<LayerMix, 'arrangerSilent'>): boolean {
  return layer.arrangerSilent === true;
}

/**
 * The rows the COMPOSER silences — 'muted' by the track's own mute, 'solo' by another track's solo
 * in its scene (a soloed engaged bus solos its members), 'bus' by its engaged home panel bus's mute.
 * Since S-210 (D-090) this silences nothing in the arrangement; it is ONLY the one-time switch-over's
 * input (compose-mute-split.ts: rows silent today because of Compose become arranger row mutes).
 */
export function composerSilence(db: Database.Database, projectId: string, catalog: SceneCatalog): Record<string, ComposerSilenceReason> {
  const out: Record<string, ComposerSilenceReason> = {};
  const wanted = new Set(catalog.tracks.map((t) => String(t.id)));
  const panelOf = new Map(catalog.tracks.map((t) => [String(t.id), t.panelId ?? null]));
  for (const scene of catalog.scenes) {
    const sceneId = String(scene.id);
    const flags = new Map(
      readEngagedBusBlobs(db, projectId, sceneId).map(({ pluginId, blob }): [string, { muted: boolean; soloed: boolean }] => [
        busKeyOf(sceneId, pluginId),
        { muted: blob.muted === true, soloed: blob.soloed === true },
      ])
    );
    const rows = readSceneLayerRows(db, projectId, sceneId);
    const panelOfRow = (row: LayerRow): string | null => panelOf.get(row.id) ?? row.plugin_id ?? null;
    const isSoloed = (row: LayerRow): boolean => {
      if (row.soloed === 1) return true;
      const panelId = panelOfRow(row);
      return panelId !== null && flags.get(busKeyOf(sceneId, panelId))?.soloed === true;
    };
    // The scene's solo set counts EVERY track of the scene, not just the arranged ones.
    const anySolo = rows.some(isSoloed);
    for (const row of rows) {
      if (!wanted.has(row.id)) continue;
      const panelId = panelOf.get(row.id) ?? null;
      if (row.muted === 1) out[row.id] = 'muted';
      else if (anySolo && !isSoloed(row)) out[row.id] = 'solo';
      else if (panelId && flags.get(busKeyOf(sceneId, panelId))?.muted === true) out[row.id] = 'bus';
    }
  }
  return out;
}

export function applyArrangerSilence(mix: ArrangementMixSnapshot, silentTrackIds: ReadonlySet<string>): ArrangementMixSnapshot {
  for (const layer of mix.layers.values()) layer.arrangerSilent = silentTrackIds.has(layer.trackId);
  return mix;
}

export interface BusMix {
  busKey: string;
  sceneId: string;
  pluginId: string;
  volumeDb: number;
  /** S-374: its scene's level (dB; absent = 0) — played on top of the bus volume. */
  sceneLevelDb?: number;
  /** The blob's fx[] (the user chain), verbatim. */
  fx: ArrangementBusFxPlan[];
}

export interface ArrangementMixSnapshot {
  /** By track uuid. */
  layers: Map<string, LayerMix>;
  /** By busKey. */
  buses: Map<string, BusMix>;
  /** S-374: each scene's level the arrangement plays (dB, by scene id; absent = 0 — or bypassed). */
  sceneLevels?: Map<string, number>;
  /**
   * S-374b: the levels play on per-scene folders (plan.scenes / arrangement.setSceneMix), so no bus
   * or layer carries `sceneLevelDb`; absent/false = folded into bus volumes and unbussed faders.
   */
  sceneFolders?: boolean;
  /** S-374b: the folders the current plan carries (set by the playback service); a level moves live only on one of them. */
  sceneFolderKeys?: ReadonlySet<string>;
}

/** How the arrangement plays scene levels (readMixSnapshot). */
export interface SceneLevelMixOptions {
  /** S-374b: on per-scene folders (true) or folded into the buses and unbussed faders (false, default). */
  folders?: boolean;
  /** False = no scene levels at all ("Hear without", Match's measurement). Default true. */
  levels?: boolean;
}

const PANEL_BUS_KEY = 'panelBus';

/** S-374: the fader the arrangement plays — the layer's own, plus its home scene's level when no bus carries it. */
export function layerFaderOutDb(layer: Pick<LayerMix, 'faderDb' | 'busKey' | 'sceneLevelDb'>): number {
  const level = layer.busKey ? 0 : layer.sceneLevelDb ?? 0;
  return level === 0 ? layer.faderDb : layer.faderDb + level;
}

/** S-374: the bus volume the arrangement plays — the composer's, plus its scene's level. */
export function busVolumeOutDb(bus: Pick<BusMix, 'volumeDb' | 'sceneLevelDb'>): number {
  const level = bus.sceneLevelDb ?? 0;
  return level === 0 ? bus.volumeDb : bus.volumeDb + level;
}

export function trackKeyOf(sceneId: string, trackId: string): string {
  return `${sceneId}|${trackId}`;
}

export function busKeyOf(sceneId: string, pluginId: string): string {
  return `${sceneId}|${pluginId}`;
}

/** Composition bus marker `bus:<pluginId>:<sceneId>` → its parts (null if not one). */
export function parsePanelBusId(panelBusId: string): { sceneId: string; pluginId: string } | null {
  if (!panelBusId.startsWith('bus:')) return null;
  const rest = panelBusId.slice(4);
  const cut = rest.lastIndexOf(':');
  if (cut <= 0 || cut === rest.length - 1) return null;
  return { pluginId: rest.slice(0, cut), sceneId: rest.slice(cut + 1) };
}

interface LayerRow {
  id: string;
  scene_id: string;
  engine_track_id: string | null;
  volume: number | null;
  pan: number | null;
  muted: number | null;
  soloed: number | null;
  /** The owning panel; sample tracks are the loops panel's. */
  plugin_id: string | null;
}

interface BusBlobShape {
  engaged?: unknown;
  volume?: unknown;
  muted?: unknown;
  soloed?: unknown;
  fx?: unknown;
}

function busFx(raw: unknown): ArrangementBusFxPlan[] {
  if (!Array.isArray(raw)) return [];
  const out: ArrangementBusFxPlan[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.pluginId !== 'string') continue;
    out.push({
      pluginId: e.pluginId,
      name: typeof e.name === 'string' ? e.name : e.pluginId,
      enabled: e.enabled !== false,
      ...(typeof e.rawState === 'string' ? { rawState: e.rawState } : {}),
      // S-110: its Dry/Wet ride with it into the arrangement's instance.
      ...(hostMixOf(e.host) ? { host: hostMixOf(e.host) as PluginHostMix } : {}),
    });
  }
  return out;
}

/** One scene's ENGAGED panelBus blobs (a malformed blob is "no bus", never a failure). */
function readEngagedBusBlobs(db: Database.Database, projectId: string, sceneId: string): Array<{ pluginId: string; blob: BusBlobShape }> {
  let rows: Array<{ plugin_id: string; value: string }>;
  try {
    rows = db
      .prepare(
        `SELECT plugin_id, value FROM plugin_data
         WHERE project_id = ? AND scope = 'scene' AND scope_id = ? AND key = ?`
      )
      .all(projectId, sceneId, PANEL_BUS_KEY) as Array<{ plugin_id: string; value: string }>;
  } catch {
    return []; // plugin_data absent (minimal DBs)
  }
  const out: Array<{ pluginId: string; blob: BusBlobShape }> = [];
  for (const row of rows) {
    let blob: BusBlobShape;
    try {
      blob = JSON.parse(row.value) as BusBlobShape;
    } catch {
      continue;
    }
    if (blob?.engaged === true) out.push({ pluginId: row.plugin_id, blob });
  }
  return out;
}

/** Read one scene's engaged buses (panelBus blobs): volume + FX (S-210: a Compose bus mute / solo isn't the arrangement's). */
export function readSceneBuses(db: Database.Database, projectId: string, sceneId: string, sceneLevelDb?: number): BusMix[] {
  const blobs = readEngagedBusBlobs(db, projectId, sceneId);
  const level = blobs.length === 0 ? 0 : sceneLevelDb ?? readSceneLevelDb(db, projectId, sceneId);
  return blobs.map(({ pluginId, blob }): BusMix => ({
    busKey: busKeyOf(sceneId, pluginId),
    sceneId,
    pluginId,
    volumeDb: typeof blob.volume === 'number' && Number.isFinite(blob.volume) ? blob.volume : 0,
    ...(level !== 0 ? { sceneLevelDb: level } : {}),
    fx: busFx(blob.fx),
  }));
}

/** Read one scene's layer rows (synth, sample and audio tracks). */
function readSceneLayerRows(db: Database.Database, projectId: string, sceneId: string): LayerRow[] {
  const synth = db
    .prepare(
      `SELECT id, scene_id, engine_track_id, volume, pan, muted, soloed, plugin_id
       FROM tracks WHERE project_id = ? AND scene_id = ?`
    )
    .all(projectId, sceneId) as LayerRow[];
  const samples = db
    .prepare(
      `SELECT id, scene_id, engine_track_id, volume, pan, muted, soloed, ? AS plugin_id
       FROM sample_tracks WHERE project_id = ? AND scene_id = ?`
    )
    .all(LOOPS_PLUGIN_ID, projectId, sceneId) as LayerRow[];
  // Audio layers (S-063b): no pan column (the engine pan is live; mix sync follows it).
  const audio = hasAudioTracksTable(db)
    ? (db
        .prepare(
          `SELECT id, scene_id, engine_track_id, volume, NULL AS pan, muted, soloed, plugin_id
           FROM audio_tracks WHERE project_id = ? AND scene_id = ? AND binding_status != 'deleted' AND transition_id IS NULL`
        )
        .all(projectId, sceneId) as LayerRow[])
    : [];
  return [...synth, ...samples, ...audio];
}

/**
 * The mix of every catalog layer and every engaged bus of the catalog's scenes: levels, pan, FX
 * (S-210: no composer mute / solo — the arrangement's mutes are its own rows'). S-374: each
 * scene's level (`sceneLevels`), folded into its buses and unbussed layers (`sceneLevelDb`) unless
 * it plays on scene folders (`opts.folders`, S-374b) or is off (`opts.levels === false`).
 */
export function readMixSnapshot(db: Database.Database, projectId: string, catalog: SceneCatalog, opts: SceneLevelMixOptions = {}): ArrangementMixSnapshot {
  const layers = new Map<string, LayerMix>();
  const buses = new Map<string, BusMix>();
  const wanted = new Set(catalog.tracks.map((t) => String(t.id)));
  const panelOf = new Map(catalog.tracks.map((t) => [String(t.id), t.panelId ?? null]));
  const levels = opts.levels === false ? new Map<string, number>() : readSceneLevels(db, projectId); // S-374
  const sceneLevels = new Map<string, number>();

  for (const scene of catalog.scenes) {
    const sceneId = String(scene.id);
    const sceneLevel = levels.get(sceneId) ?? 0;
    if (sceneLevel !== 0) sceneLevels.set(sceneId, sceneLevel);
    // The fold: a folder engine plays the level on the scene's folder instead.
    const level = opts.folders ? 0 : sceneLevel;
    for (const bus of readSceneBuses(db, projectId, sceneId, level)) buses.set(bus.busKey, bus);
    const rows = readSceneLayerRows(db, projectId, sceneId).filter((r: LayerRow): boolean => wanted.has(r.id));
    for (const row of rows) {
      const panelId = panelOf.get(row.id) ?? null;
      const busKey = panelId ? busKeyOf(sceneId, panelId) : null;
      layers.set(row.id, {
        trackId: row.id,
        sceneId,
        trackKey: trackKeyOf(sceneId, row.id),
        engineTrackId: row.engine_track_id,
        panelId,
        busKey: busKey && buses.has(busKey) ? busKey : null,
        faderDb: trackFaderDb(row.volume),
        pan: typeof row.pan === 'number' ? row.pan : 0,
        ...(level !== 0 ? { sceneLevelDb: level } : {}),
      });
    }
  }
  return { layers, buses, sceneLevels, ...(opts.folders ? { sceneFolders: true } : {}) };
}
