/**
 * S-550 slice A2 (note §1 S11, §2.0): the PURE remaps of the .sas archive import: the arrangement document re-keyed
 * through scene and track maps, an arrangement-scoped plugin_data entry (the compose-mute-split marker, the song lyric
 * document) and the song lyric document itself. No DB, no store: the copy converter's stage A imports these under
 * T2's lint. (The archive module itself, arrangement-archive.ts, was deleted in S-591C: no production caller.)
 */
import {
  asArrangementId,
  asSceneId,
  asTrackId,
  MAX_PICKUP_BARS,
  type ArrangementDoc,
  type LayerLane,
  type SceneId,
  type TrackId,
  type Variant,
} from '@signalsandsorcery/arranger-contract';
import type { SongLyrics } from '../../../shared/types/song-lyrics.types';
import { parseSongLyrics, SONG_LYRICS_KEY, SONG_LYRICS_PLUGIN_ID } from './song-lyrics-parse';
import { MUTE_SPLIT_KEY, MUTE_SPLIT_PLUGIN_ID } from './compose-mute-split-keys';

/** The contract's bounds on take picks (S-319; apply.ts MAX_ALT_ORDER / MAX_ALT_PICKS, not exported). */
export const MAX_ALT_ORDER = 1023;
export const MAX_ALT_PICKS = 64;
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isWholeBarNumber = (n: unknown): boolean => typeof n === 'number' && Number.isInteger(n) && n >= 1;
const isInsideBar = (n: unknown): boolean => typeof n === 'number' && Number.isFinite(n) && n > 0;

/** S-373: the contract's SubBarLane shape (bars → '0'/'1' steps; points at whole bars + quarter notes inside them). */
function isArchivedSubBar(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const { play, splits, phaseSegments } = value;
  if (play !== undefined && !(isRecord(play) && Object.entries(play).every(([bar, steps]) => /^[1-9][0-9]*$/.test(bar) && typeof steps === 'string' && /^[01]{2,}$/.test(steps)))) {
    return false;
  }
  if (splits !== undefined && !(Array.isArray(splits) && splits.every((p: unknown) => isRecord(p) && isWholeBarNumber(p.bar) && isInsideBar(p.atBeats)))) return false;
  const segmentOk = (seg: unknown): boolean =>
    isRecord(seg) && isWholeBarNumber(seg.fromBar) && isInsideBar(seg.atBeats) && typeof seg.offsetBeats === 'number' && Number.isFinite(seg.offsetBeats) && seg.offsetBeats >= 0;
  if (phaseSegments !== undefined && !(Array.isArray(phaseSegments) && phaseSegments.every(segmentOk))) return false;
  return true;
}

/** A lane as stored, less a sub-bar detail this app can't read (it then plays its covering bars). */
function withReadableSubBar(lane: LayerLane, variantId: string, trackId: string): LayerLane {
  if (lane.subBar === undefined || isArchivedSubBar(lane.subBar)) return lane;
  console.warn(`[ArrangementArchive] variant ${variantId}, layer ${trackId}: its sub-bar detail is not one this app can read — dropped (it plays its whole bars)`);
  const rest: LayerLane = { ...lane };
  delete rest.subBar;
  return rest;
}

export interface ArrangementIdMaps {
  /** The restored arrangement's new id. */
  arrangementId: string;
  /** The imported project. */
  projectId: string;
  sceneIds: ReadonlyMap<string, string>;
  /** Tracks, audio tracks and sample tracks together (each id is a UUID: one map is unambiguous). */
  trackIds: ReadonlyMap<string, string>;
}

/** The document re-keyed into the imported project (see the module doc for what is remapped). */
export function remapArrangementDoc(doc: ArrangementDoc, maps: ArrangementIdMaps): ArrangementDoc {
  const track = (id: string): string => maps.trackIds.get(id) ?? id;
  const variants: ArrangementDoc['variants'] = {};
  for (const variant of Object.values(doc.variants)) {
    const layers: Variant['layers'] = {};
    for (const [trackId, lane] of Object.entries(variant.layers)) layers[asTrackId(track(trackId))] = withReadableSubBar(lane, variant.id, trackId);
    const sceneId = String(variant.sceneId);
    variants[variant.id] = { ...variant, sceneId: asSceneId(maps.sceneIds.get(sceneId) ?? sceneId), layers };
  }
  let trackStates: ArrangementDoc['trackStates'];
  if (doc.trackStates) {
    trackStates = {};
    for (const [trackId, state] of Object.entries(doc.trackStates)) trackStates[asTrackId(track(trackId))] = state;
  }
  // S-270: a scene's gain follows its scene into the imported project (`...doc` would carry the old ids).
  let sceneGains: ArrangementDoc['sceneGains'];
  if (doc.sceneGains) {
    sceneGains = {};
    for (const [sceneId, gain] of Object.entries(doc.sceneGains)) sceneGains[asSceneId(maps.sceneIds.get(sceneId) ?? sceneId)] = gain;
  }
  // S-284 / S-285: the Arrange row order follows its scenes and tracks (scene ids in the lists and as
  // trackOrder keys, track ids in the trackOrder lists).
  let layout: ArrangementDoc['layout'];
  if (doc.layout) {
    const scene = (id: string): SceneId => asSceneId(maps.sceneIds.get(id) ?? id);
    layout = {};
    if (doc.layout.sceneOrder) layout.sceneOrder = doc.layout.sceneOrder.map((id: SceneId): SceneId => scene(String(id)));
    if (doc.layout.trackOrder) {
      const trackOrder: Record<SceneId, TrackId[]> = {};
      for (const [sceneId, ids] of Object.entries(doc.layout.trackOrder)) {
        trackOrder[scene(sceneId)] = ids.map((id: TrackId): TrackId => asTrackId(track(String(id))));
      }
      layout.trackOrder = trackOrder;
    }
  }
  // S-319: an instance's take picks, kept only where well-formed (the archive is outside input).
  const instances: ArrangementDoc['instances'] = {};
  for (const inst of Object.values(doc.instances)) {
    if (inst.altPicks === undefined) {
      instances[inst.id] = inst;
      continue;
    }
    const { altPicks: raw, ...rest } = inst;
    const picks = Object.entries(isRecord(raw) ? raw : {})
      .filter((e): e is [string, number] => typeof e[1] === 'number' && Number.isInteger(e[1]) && e[1] >= 0 && e[1] <= MAX_ALT_ORDER)
      .slice(0, MAX_ALT_PICKS);
    instances[inst.id] = picks.length > 0 ? { ...rest, altPicks: Object.fromEntries(picks) } : rest;
  }
  // S-385: the pickup bars (no ids inside), kept only when well-formed (the archive is outside input).
  const { pickupBars, ...rest } = doc;
  const pickupOk = typeof pickupBars === 'number' && Number.isInteger(pickupBars) && pickupBars >= 1 && pickupBars <= MAX_PICKUP_BARS;
  return {
    ...rest,
    id: asArrangementId(maps.arrangementId),
    projectId: maps.projectId,
    instances,
    variants,
    ...(trackStates ? { trackStates } : {}),
    ...(sceneGains ? { sceneGains } : {}),
    ...(layout ? { layout } : {}),
    ...(pickupOk ? { pickupBars } : {}),
  };
}

/**
 * A plugin_data row scoped to an arrangement ('arrangement' scope): its scope id follows the
 * arrangement's new id, and the compose-mute-split marker's track list follows the track map. A row
 * of an arrangement the archive doesn't carry is left exactly as before.
 *
 * S-406: the song lyric document (`sas:lyrics` / `song`) follows the import too: its `arrangementId` is the new
 * arrangement's, every section's and spare verse's `sceneId` goes through the scene map and `voiceTrackDbId`
 * through the track map (ids not in a map stay, like the document's own lanes). Instance ids are
 * arrangement-scoped and stay, so the sections still key the restored placements.
 */
export function remapArrangementScopedEntry(
  entry: { pluginId: string; scopeId: string; key: string; value: string },
  arrangementIds: ReadonlyMap<string, string>,
  trackIds: ReadonlyMap<string, string>,
  sceneIds: ReadonlyMap<string, string> = new Map()
): { scopeId: string; value: string } {
  const scopeId = arrangementIds.get(entry.scopeId);
  if (!scopeId) return { scopeId: entry.scopeId, value: entry.value };
  if (entry.pluginId === SONG_LYRICS_PLUGIN_ID && entry.key === SONG_LYRICS_KEY) {
    return { scopeId, value: remapSongLyricsValue(entry.value, scopeId, sceneIds, trackIds) };
  }
  if (entry.pluginId !== MUTE_SPLIT_PLUGIN_ID || entry.key !== MUTE_SPLIT_KEY) return { scopeId, value: entry.value };
  try {
    const parsed: unknown = JSON.parse(entry.value);
    if (!isRecord(parsed) || !Array.isArray(parsed.mutedTrackIds)) return { scopeId, value: entry.value };
    const mutedTrackIds = parsed.mutedTrackIds.map((id: unknown): unknown => (typeof id === 'string' ? trackIds.get(id) ?? id : id));
    return { scopeId, value: JSON.stringify({ ...parsed, mutedTrackIds }) };
  } catch {
    return { scopeId, value: entry.value };
  }
}

/** S-406: the song lyric document's ids through the import's maps (an unreadable value is kept as it was). */
export function remapSongLyricsValue(
  value: string,
  arrangementId: string,
  sceneIds: ReadonlyMap<string, string>,
  trackIds: ReadonlyMap<string, string>
): string {
  const doc = parseSongLyrics(value);
  if (!doc) return value;
  const track = (id: string | null): string | null => (id ? trackIds.get(id) ?? id : null);
  const scene = (id: string): string => sceneIds.get(id) ?? id;
  const sections: SongLyrics['sections'] = {};
  for (const [id, s] of Object.entries(doc.sections)) sections[id] = { ...s, sceneId: scene(s.sceneId), voiceTrackDbId: track(s.voiceTrackDbId) };
  const spare = doc.spare.map((v) => ({ ...v, sceneId: scene(v.sceneId), voiceTrackDbId: track(v.voiceTrackDbId) }));
  return JSON.stringify({ ...doc, arrangementId, sections, spare });
}
