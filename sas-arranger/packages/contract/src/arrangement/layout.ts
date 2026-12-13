/**
 * The Arrange view's row order (S-284 / S-285, contract 0.10.0): the order
 * of the scene groups down the left of the Arrange view (each group's tracks
 * move with it), and each group's track order. VIEW state: lowering,
 * playback, renders and the section handles (A1, B2 — the catalog's letters)
 * never read it; Compose keeps the catalog's order.
 *
 * Readers take the document's `layout` over the catalog: the listed ids in
 * their order, then any the lists don't name (added since) in catalog order;
 * ids the catalog no longer has are skipped. A track never leaves its home
 * scene's group. Moves write the WHOLE list (only ids the catalog knows), or
 * null once it equals the catalog's order again — one op, its own undo.
 */
import type { ArrangementDoc, CatalogScene, CatalogTrack, Op, SceneCatalog, SceneId, TrackId } from './types';

type LayoutOf = Pick<ArrangementDoc, 'layout'> | null | undefined;

/** `items` by `order` (listed first, in its order), then the rest in their own order. */
function byOrder<T extends { id: string }>(items: readonly T[], order: readonly string[] | undefined): T[] {
  if (!order || order.length === 0) return [...items];
  const rank = new Map(order.map((id, i) => [id, i]));
  const listed = items.filter((x) => rank.has(x.id)).sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
  return [...listed, ...items.filter((x) => !rank.has(x.id))];
}

/** The catalog's scenes in the Arrange view's order. */
export function orderedScenes(doc: LayoutOf, catalog: Pick<SceneCatalog, 'scenes'>): CatalogScene[] {
  return byOrder(catalog.scenes, doc?.layout?.sceneOrder);
}

/** A scene group's tracks (those whose home it is) in the Arrange view's order. */
export function orderedTracks(doc: LayoutOf, catalog: Pick<SceneCatalog, 'tracks'>, sceneId: SceneId): CatalogTrack[] {
  return byOrder(
    catalog.tracks.filter((t) => t.homeSceneId === sceneId),
    doc?.layout?.trackOrder?.[sceneId]
  );
}

/** `ids` with `id` moved to `toIndex` (clamped); null when it isn't there. */
function moved<T extends string>(ids: readonly T[], id: T, toIndex: number): T[] | null {
  const from = ids.indexOf(id);
  if (from < 0) return null;
  const rest = ids.filter((x) => x !== id);
  const at = Math.max(0, Math.min(rest.length, Math.round(toIndex)));
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}

const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Move a scene group (its tracks with it) so it ends up at `toIndex` (0 = the
 * top) of the Arrange view's groups. [] when nothing changes.
 */
export function moveSceneOps(doc: ArrangementDoc, catalog: Pick<SceneCatalog, 'scenes'>, sceneId: SceneId, toIndex: number): Op[] {
  const now = orderedScenes(doc, catalog).map((s) => s.id);
  const next = moved(now, sceneId, toIndex);
  if (!next || same(next, now)) return [];
  const natural = catalog.scenes.map((s) => s.id);
  return [{ op: 'set_scene_order', order: same(next, natural) ? null : next }];
}

/**
 * Move a track within its home scene's group so it ends up at `toIndex`
 * (0 = the group's first row). [] when nothing changes or the catalog
 * doesn't know the track.
 */
export function moveTrackOps(doc: ArrangementDoc, catalog: Pick<SceneCatalog, 'tracks'>, trackId: TrackId, toIndex: number): Op[] {
  const track = catalog.tracks.find((t) => t.id === trackId);
  if (!track) return [];
  const sceneId = track.homeSceneId;
  const now = orderedTracks(doc, catalog, sceneId).map((t) => t.id);
  const next = moved(now, trackId, toIndex);
  if (!next || same(next, now)) return [];
  const natural = catalog.tracks.filter((t) => t.homeSceneId === sceneId).map((t) => t.id);
  return [{ op: 'set_track_order', sceneId, order: same(next, natural) ? null : next }];
}
