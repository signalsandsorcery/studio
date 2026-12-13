/**
 * S-346: deck clones are not scenes. `deck.cloneScene` names its folder `perf_` + the source scene's name
 * (DeckManager::cloneSceneToDeck) and parents it under a deck folder, so `scene.list` returns it as if it were a
 * scene. Every agent-facing scene list and selector leaves these out.
 */
export const DECK_CLONE_PREFIX = 'perf_';

export function isDeckCloneName(name: string): boolean {
  return name.startsWith(DECK_CLONE_PREFIX);
}
