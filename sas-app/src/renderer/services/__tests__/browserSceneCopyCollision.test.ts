import { duplicateScene, projectStateKey, saveSceneContractPrompt, type StorageLike } from '../browserProjectPersistence';

function seeded(): StorageLike & { raw(): string } {
  const map = new Map<string, string>();
  const chords = Array(16).fill('C:maj');
  const scene = (id: string, name: string) =>
    ({ id, name, contractPrompt: name, key: { tonic: 'C', mode: 'major' }, chords, bars: 4, timeSignature: '4/4', updatedAt: 't0' });
  map.set(projectStateKey('p'), JSON.stringify({
    projectId: 'p', activeSceneId: 'A', updatedAt: 't0', scenes: { A: scene('A', 'Verse'), B: scene('B', 'Chorus') },
  }));
  return {
    getItem: k => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); }, removeItem: k => { map.delete(k); },
    raw: () => map.get(projectStateKey('p'))!,
  };
}

describe('duplicateScene never replaces an existing scene', () => {
  afterEach(() => jest.restoreAllMocks());

  it('keeps an edited copy when a second copy lands on the same clock tick', () => {
    jest.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const store = seeded();
    const first = duplicateScene('p', 'A', undefined, store);
    expect(saveSceneContractPrompt('p', first.sceneId!, 'EDITED', store).success).toBe(true);
    const before = JSON.parse(store.raw()).scenes;
    const second = duplicateScene('p', 'A', undefined, store);
    expect(second.success).toBe(true);
    expect(second.sceneId).not.toBe(first.sceneId);
    expect(JSON.parse(store.raw()).scenes).toMatchObject(before);
  });

  it.each([['another scene', 'A', 'B'], ['the source itself', 'A', 'A'], ['a missing source', 'gone', undefined], ['a missing source onto B', 'gone', 'B']])(
    'refuses %s and leaves every stored byte and the selection alone', (_label, source, target) => {
      const store = seeded();
      const before = store.raw();
      expect(duplicateScene('p', source, target, store).success).toBe(false);
      expect(store.raw()).toBe(before);
    });
});
