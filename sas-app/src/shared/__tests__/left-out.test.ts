import { asArrangementId, asSceneId, asTrackId, orderedInstances, seedDoc, type ArrangementDoc, type SceneCatalog } from '@signalsandsorcery/arranger-contract';
import { leftOut, leftOutWords } from '../left-out';

const scene = (id: string, name: string) => ({ id: asSceneId(id), name, loopBars: 4, meter: '4/4' });
const track = (id: string, home: string, name: string) => ({ id: asTrackId(id), homeSceneId: asSceneId(home), name });
const catalog: SceneCatalog = {
  scenes: [scene('a', 'Verse'), scene('b', 'Drop')],
  tracks: [track('a1', 'a', 'Lead'), track('a2', 'a', 'Bass'), track('b1', 'b', 'Kick')],
};
const song = (trackStates: Record<string, object>): ArrangementDoc =>
  ({ ...seedDoc(catalog, null, { arrangementId: asArrangementId('song'), projectId: 'p', name: 'Song' }), trackStates }) as ArrangementDoc;
const none = new Set<string>();
const names = (rows: { name: string }[]): string[] => rows.map(({ name }) => name);

it('a whole song leaves nothing out and nothing is said', () => {
  const left = leftOut(song({}), catalog, none);
  expect(left).toEqual({ silencedRows: [], soloedRows: [], silentScenes: [], heardAnyway: [] });
  expect(leftOutWords(left)).toEqual({ first: '', rows: '' });
  expect(leftOutWords({})).toEqual({ first: '', rows: '' });
});

it('a Solo that was left on names itself, the rows beside it, and the scene that it empties', () => {
  const left = leftOut(song({ a1: { soloed: true } }), catalog, none);
  expect([names(left.soloedRows), names(left.silencedRows), names(left.silentScenes)]).toEqual([['Lead (Verse)'], ['Bass (Verse)', 'Kick (Drop)'], ['Drop']]);
  expect(leftOutWords(left).first).toBe('Solo is on in the Arranger for Lead (Verse). Nothing is heard in the scene Drop.');
});

it('a muted row is left out without a word of Solo; a scene whose only row it is, is silent', () => {
  const one = leftOut(song({ a1: { muted: true } }), catalog, none);
  expect([names(one.silencedRows), one.silentScenes, leftOutWords(one).first]).toEqual([['Lead (Verse)'], [], '']);
  expect(names(leftOut(song({ b1: { muted: true } }), catalog, none).silentScenes)).toEqual(['Drop']);
});

it('a row of another scene that plays in a section is heard in an export, and is not in the song for the player', () => {
  const doc = song({ b1: { muted: true } });
  const drop = orderedInstances(doc).map(({ variantId }) => doc.variants[variantId]).find(({ sceneId }) => sceneId === 'b')!;
  drop.layers = { [asTrackId('a2')]: { play: 'on' } };
  expect(leftOut(doc, catalog, none).silentScenes).toEqual([]);
  expect(names(leftOut(doc, catalog, none, true).silentScenes)).toEqual(['Drop']);
});

it('a scene that is not in the song is not spoken of, and a long list is cut', () => {
  const doc = song({ b1: { muted: true } });
  for (const { id, variantId } of orderedInstances(doc)) if (doc.variants[variantId].sceneId === 'b') delete doc.instances[id];
  expect(leftOut(doc, catalog, none).silentScenes).toEqual([]);
  expect(leftOutWords({ silencedRows: Array.from({ length: 9 }, (_, i) => ({ name: `T${i}` })) }).rows).toContain('T5 and 3 more.');
});

it('a track that is muted in Compose only is said to be in the song; an alternative that rests, and a row muted here too, are not', () => {
  const muted = new Set(['a1', 'a2', 'b1']);
  const takes = { ...catalog, tracks: catalog.tracks.map((one) => (one.id === 'a2' ? { ...one, altGroupId: 'g', altOrder: 1 } : one)) };
  const left = leftOut(song({ b1: { muted: true } }), takes, muted);
  expect(names(left.heardAnyway)).toEqual(['Lead (Verse)']);
  expect(leftOutWords({ heardAnyway: left.heardAnyway }).first).toBe('Muted in Compose, but in the song: Lead (Verse). Mute in Compose is for listening there only.');
});
