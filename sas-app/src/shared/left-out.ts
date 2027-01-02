/**
 * What an export or a published song leaves out, because nobody hears it in the Arranger: rows that are muted there, rows
 * beside one whose Solo is on, and scenes of which nothing is left. Said before it is made, as a Solo is easily forgotten.
 * Mute and Solo in Compose do not count, as the Arranger has its own. So a track that is muted there is in the song, and that is said too.
 */
import { isTrackAudible, orderedInstances, silentTracks, type ArrangementDoc, type SceneCatalog } from '@signalsandsorcery/arranger-contract';

export interface LeftOut {
  silencedRows: { name: string }[];
  /** The rows whose Solo silences the others. */
  soloedRows: { name: string }[];
  /** Scenes of the song in which no row is heard. */
  silentScenes: { name: string }[];
  /** Muted in Compose, and in the song all the same. */
  heardAnyway: { name: string }[];
}

/** `muted`: the tracks that Compose does not play. `whole`: the song for the player, which has each scene with its own rows only. Else a row of another scene that plays in a section counts. */
export function leftOut(doc: ArrangementDoc, catalog: Pick<SceneCatalog, 'scenes' | 'tracks'>, muted: ReadonlySet<string>, whole = false): LeftOut {
  const heard = (id: SceneCatalog['tracks'][number]['id']): boolean => isTrackAudible(doc, id, catalog);
  const silent = new Set<string>(silentTracks(doc, catalog));
  const scenes = new Map<string, string>(catalog.scenes.map(({ id, name }) => [id, name]));
  const sounds = new Map<string, boolean>();
  for (const { variantId } of orderedInstances(doc)) {
    const variant = doc.variants[variantId];
    if (!variant) continue;
    const own = catalog.tracks.some(({ id, homeSceneId }) => homeSceneId === variant.sceneId && heard(id));
    const guest = !whole && catalog.tracks.some(({ id, homeSceneId }) => {
      const play = variant.layers[id]?.play;
      return homeSceneId !== variant.sceneId && play !== undefined && play !== 'off' && heard(id);
    });
    sounds.set(variant.sceneId, sounds.get(variant.sceneId) || own || guest);
  }
  const named = (name: string | null | undefined, other: string): { name: string } => ({ name: name?.trim() || other });
  const row = ({ name, homeSceneId }: SceneCatalog['tracks'][number]): { name: string } => {
    const scene = scenes.size > 1 ? scenes.get(homeSceneId)?.trim() : undefined;
    return named(`${name?.trim() || 'Track'}${scene ? ` (${scene})` : ''}`, 'Track');
  };
  return {
    silencedRows: catalog.tracks.filter(({ id }) => silent.has(id)).map(row),
    soloedRows: catalog.tracks.filter(({ id }) => doc.trackStates?.[id]?.soloed === true).map(row),
    // Of alternatives one plays, and the others are muted for it.
    heardAnyway: catalog.tracks.filter(({ id, homeSceneId, altGroupId }) => muted.has(id) && !altGroupId && sounds.has(homeSceneId) && heard(id)).map(row),
    silentScenes: [...sounds].flatMap(([id, any]) => (any ? [] : [named(scenes.get(id), 'Scene')])),
  };
}

const MOST_NAMES = 6;
const list = (rows: readonly { name: string }[]): string => {
  const names = rows.slice(0, MOST_NAMES).map(({ name }) => name).join(', ');
  return rows.length > MOST_NAMES ? `${names} and ${rows.length - MOST_NAMES} more` : names;
};

/** `first`: what is hardly ever meant. `rows`: what is left out. Each is empty when there is nothing to say. */
export function leftOutWords({ silencedRows = [], soloedRows = [], silentScenes = [], heardAnyway = [] }: Partial<LeftOut>): { first: string; rows: string } {
  const solo = soloedRows.length && silencedRows.length ? `Solo is on in the Arranger for ${list(soloedRows)}.` : '';
  const scenes = silentScenes.length ? `Nothing is heard in ${silentScenes.length === 1 ? 'the scene' : 'the scenes'} ${list(silentScenes)}.` : '';
  const anyway = heardAnyway.length ? `Muted in Compose, but in the song: ${list(heardAnyway)}. Mute in Compose is for listening there only.` : '';
  return {
    first: [solo, scenes, anyway].filter(Boolean).join(' '),
    rows: silencedRows.length ? `Left out (muted or soloed out here — you don't hear ${silencedRows.length === 1 ? 'it' : 'them'}): ${list(silencedRows)}.` : '',
  };
}
