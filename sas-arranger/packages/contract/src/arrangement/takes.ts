/**
 * Alternatives groups in the arrangement (S-319, contract 0.11.0, Steve's
 * D-124 / D-126): tracks of one home scene that share an `altGroupId` are
 * alternatives of one part — a vocal reading's takes, a kit's fills. Tracks
 * that share an `altOrder` are one UNIT and play together (a take's lead and
 * harmonies).
 *
 * In each instance of the scene ONE unit plays: the instance's explicit pick
 * (`altPicks[groupId]`) when it names a unit that exists, else the unit at
 * its position — the k-th instance of the scene (its handle number: A2 → 2)
 * plays unit (k − 1) mod n, units in ascending altOrder. The other units
 * REST there: silent, their placed treatments deferred. A guest (a member
 * playing in another scene's instance) is unaffected, and a catalog without
 * groups lowers exactly as before.
 *
 * Readers of WHAT PLAYS (lowering, the editor's drawing, level matching) use
 * `effectiveLayerPlay`; ops that rewrite a variant keep reading the variant's
 * own play (`resolveLayerPlay`), or they would write a resting take off for
 * every instance sharing the variant.
 */
import { resolveLayerPlay } from './apply';
import { orderedInstances } from './order';
import type { ArrangementDoc, CatalogTrack, Instance, InstanceId, LayerPlay, SceneCatalog, SceneId, Variant } from './types';

const unitsCache = new WeakMap<readonly CatalogTrack[], Map<string, number[]>>();

/** Each alternatives group's units (its distinct altOrder values, ascending), by group id. */
export function altGroupUnits(catalog: Pick<SceneCatalog, 'tracks'>): ReadonlyMap<string, readonly number[]> {
  const cached = unitsCache.get(catalog.tracks);
  if (cached) return cached;
  const sets = new Map<string, Set<number>>();
  for (const track of catalog.tracks) {
    if (!track.altGroupId) continue;
    const set = sets.get(track.altGroupId) ?? new Set<number>();
    set.add(track.altOrder ?? 0);
    sets.set(track.altGroupId, set);
  }
  const units = new Map([...sets].map(([groupId, set]) => [groupId, [...set].sort((a, b) => a - b)]));
  unitsCache.set(catalog.tracks, units);
  return units;
}

/** Each instance's ordinal among the instances of its scene, in timeline order: its handle number (A2 → 2). */
export function instanceOrdinals(doc: Pick<ArrangementDoc, 'instances' | 'variants'>): Map<InstanceId, number> {
  const counts = new Map<SceneId, number>();
  const out = new Map<InstanceId, number>();
  for (const instance of orderedInstances(doc)) {
    const sceneId = doc.variants[instance.variantId]?.sceneId;
    if (sceneId === undefined) continue; // a dangling instance: lowering skips it too
    const ordinal = (counts.get(sceneId) ?? 0) + 1;
    counts.set(sceneId, ordinal);
    out.set(instance.id, ordinal);
  }
  return out;
}

/** The unit that plays: `pick` when it is one of `units`, else the unit at the instance's position. */
export function chosenUnit(units: readonly number[], pick: number | undefined, ordinal: number): number {
  if (pick !== undefined && units.includes(pick)) return pick;
  const n = units.length;
  return units[(((ordinal - 1) % n) + n) % n];
}

/**
 * Where `track` stands in an instance of `sceneId` (the instance's scene) as
 * far as its alternatives group goes: 'chosen' (its unit plays there),
 * 'resting' (another unit does), or null — no group, or a guest there.
 */
export function altChoice(
  catalog: Pick<SceneCatalog, 'tracks'>,
  track: Pick<CatalogTrack, 'homeSceneId' | 'altGroupId' | 'altOrder'>,
  instance: Pick<Instance, 'altPicks'>,
  ordinal: number,
  sceneId: SceneId
): 'chosen' | 'resting' | null {
  const groupId = track.altGroupId;
  if (!groupId || track.homeSceneId !== sceneId) return null;
  const units = altGroupUnits(catalog).get(groupId);
  if (!units || units.length === 0) return null;
  return chosenUnit(units, instance.altPicks?.[groupId], ordinal) === (track.altOrder ?? 0) ? 'chosen' : 'resting';
}

/** What a layer plays in an instance: its variant's play, or 'off' while its unit rests there. */
export function effectiveLayerPlay(
  variant: Variant,
  track: CatalogTrack,
  instance: Pick<Instance, 'altPicks'>,
  ordinal: number,
  catalog: Pick<SceneCatalog, 'tracks'>
): LayerPlay {
  return altChoice(catalog, track, instance, ordinal, variant.sceneId) === 'resting' ? 'off' : resolveLayerPlay(variant, track).play;
}
