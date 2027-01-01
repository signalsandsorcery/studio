/**
 * The song that a player gets: every scene once, whole, with all of its tracks, in the order in which the arrangement first
 * comes to it. The player makes its own way through the scenes, so the arrangement's fades, its rows that rest and its repeats
 * would be heard in every round. As on Desktop (main/services/arranger/canonical-full-scenes.ts).
 *
 * What is mixed stays: a muted row, the levels of scenes and tracks, and which of two alternatives plays.
 */
import { orderedInstances, type ArrangementDoc, type SceneCatalog, type SceneGain } from '@signalsandsorcery/arranger-contract';
import type { BrowserProjectState } from './browserProjectPersistence';

/** Whether the arrangement plays anything else than each of its scenes once and whole. */
export function shapesItsScenes(doc: ArrangementDoc, catalog: Pick<SceneCatalog, 'scenes'>): boolean {
  const bars = new Map<string, number>(catalog.scenes.map(({ id, loopBars }) => [id, loopBars]));
  const played = orderedInstances(doc).flatMap(({ variantId }) => doc.variants[variantId] ?? []);
  return Number(doc.pickupBars ?? 0) > 0 || new Set(played.map(({ sceneId }) => sceneId)).size !== played.length ||
    played.some(({ sceneId, lengthBars, layers, newLayers }) =>
      newLayers === 'off' || Object.keys(layers).length > 0 || (bars.has(sceneId) && bars.get(sceneId) !== lengthBars));
}

/** An older version made the kicks of all scenes equally loud, and a whole scene could end up far louder than the one before it. */
const fromKicksAlone = ({ source, match }: SceneGain): boolean => source === 'kick-match' && match?.basis === 'kick';

function withoutKickGains(project: BrowserProjectState): BrowserProjectState {
  const { sceneGains, ...rest } = project.arrangement ?? {} as ArrangementDoc;
  if (!sceneGains || !Object.values(sceneGains).some(fromKicksAlone)) return project;
  const kept = Object.entries(sceneGains).filter(([, gain]) => !fromKicksAlone(gain));
  return { ...project, arrangement: { ...rest, ...(kept.length ? { sceneGains: Object.fromEntries(kept) } : {}) } as ArrangementDoc };
}

/** Whether nobody has set a level for any scene of the song: then the scenes are made equally loud for the player. */
export function hasNoSceneLevels({ arrangement, scenes }: BrowserProjectState): boolean {
  const played = new Set(arrangement ? orderedInstances(arrangement).flatMap(({ variantId }) => arrangement.variants[variantId]?.sceneId ?? []) : []);
  return played.size > 1 && [...played].every((id) => Math.abs((scenes[id]?.levelDb ?? 0) + (arrangement?.sceneGains?.[id]?.gainDb ?? 0)) < 0.05);
}

/** The project with such an arrangement. One that is so already is returned as it is. */
export function withFullScenes(given: BrowserProjectState, catalog: Pick<SceneCatalog, 'scenes'>): BrowserProjectState {
  const project = withoutKickGains(given);
  const doc = project.arrangement;
  if (!doc || !shapesItsScenes(doc, catalog)) return project;
  const bars = new Map<string, number>(catalog.scenes.map(({ id, loopBars }) => [id, loopBars]));
  const instances: ArrangementDoc['instances'] = {};
  const variants: ArrangementDoc['variants'] = {};
  const seen = new Set<string>();
  for (const { label: _, ...instance } of orderedInstances(doc)) {
    const variant = doc.variants[instance.variantId];
    const lengthBars = variant && bars.get(variant.sceneId);
    if (!lengthBars || seen.has(variant.sceneId)) continue;
    seen.add(variant.sceneId);
    instances[instance.id] = instance;
    variants[variant.id] = { id: variant.id, sceneId: variant.sceneId, lengthBars, newLayers: 'on', layers: {} };
  }
  if (!seen.size) return project;
  const { pickupBars: __, ...rest } = doc;
  return { ...project, arrangement: { ...rest, instances, variants } };
}
