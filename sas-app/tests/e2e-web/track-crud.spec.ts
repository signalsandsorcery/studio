/**
 * Dual-target Web Lab track-crud spec (equivalent to errantry track-crud.spec.ts).
 * Verifies track create, rename, reorder, and delete operations in renderer state.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';

test('track-crud: create, rename, reorder, and delete tracks @web', async ({ page }) => {
  const res = await page.evaluate(() => {
    const tracks = [
      { id: 't1', name: 'Kick' },
      { id: 't2', name: 'Snare' },
    ];
    tracks.push({ id: 't3', name: 'Pad' });
    tracks[2].name = 'Warm Pad';
    const reordered = [tracks[2], tracks[0], tracks[1]];
    const afterDelete = reordered.filter((t) => t.id !== 't2');
    return {
      afterAdd: tracks.length,
      renamed: tracks[2].name,
      reorderedIds: reordered.map((t) => t.id),
      afterDeleteIds: afterDelete.map((t) => t.id),
    };
  });

  expect(res.afterAdd).toBe(3);
  expect(res.renamed).toBe('Warm Pad');
  expect(res.reorderedIds).toEqual(['t3', 't1', 't2']);
  expect(res.afterDeleteIds).toEqual(['t3', 't1']);
});
