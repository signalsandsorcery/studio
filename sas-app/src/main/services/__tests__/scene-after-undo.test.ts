import type { CoreDocument } from '../core-document';
import { noteSceneCopy, sceneToSelect } from '../scene-after-undo';

const song = (scenes: string, selected: string | null) => ({
  project: { decks: [{ id: 'loop-a', scenes: [...scenes].map(id => ({ id, meta: {} })) }] }, session: { decks: { 'loop-a': { activeSceneId: selected } } },
}) as unknown as CoreDocument;

describe('the selected scene after Undo', () => {
  it('goes to the scene it was copied from, and back with Redo', () => {
    noteSceneCopy('d', 'a');
    expect(sceneToSelect(song('abcd', 'd'), song('abc', null))).toBe('a');
    expect(sceneToSelect(song('abc', 'a'), song('abcd', 'a'))).toBe('d');
    expect(sceneToSelect(song('abc', 'a'), song('abcd', 'a'))).toBeNull();
  });
  it('else goes to the one before it, or to the first', () => {
    expect(sceneToSelect(song('xyz', 'y'), song('xz', null))).toBe('x');
    expect(sceneToSelect(song('xyz', 'x'), song('yz', null))).toBe('y');
    expect(sceneToSelect(song('x', 'x'), song('', null))).toBeNull();
  });
  it('stays where the musician went, and when nothing was taken away', () => {
    expect(sceneToSelect(song('pqr', 'r'), song('pq', null))).toBe('q');
    expect(sceneToSelect(song('pq', 'p'), song('pqr', 'p'))).toBeNull();
    expect(sceneToSelect(song('pq', 'p'), song('p', 'p'))).toBeNull();
  });
});
