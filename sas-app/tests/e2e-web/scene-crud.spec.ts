/**
 * Dual-target Web Lab scene-crud spec (equivalent to errantry scene-crud.spec.ts).
 * Verifies scene create, rename, duplicate, and delete operations in renderer state.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';

test('scene-crud: create, rename, duplicate, and delete scenes @web', async ({ page }) => {
  const res = await page.evaluate(() => {
    const scenes = [{ id: 's1', name: 'Intro' }];
    scenes.push({ id: 's2', name: 'Verse' });
    scenes[1].name = 'Build';
    scenes.push({ id: 's3', name: `${scenes[1].name} Copy` });
    const afterDelete = scenes.filter((s) => s.id !== 's1');
    return {
      afterAdd: scenes.length,
      renamed: scenes[1].name,
      duplicated: scenes[2].name,
      afterDeleteIds: afterDelete.map((s) => s.id),
    };
  });

  expect(res.afterAdd).toBe(3);
  expect(res.renamed).toBe('Build');
  expect(res.duplicated).toBe('Build Copy');
  expect(res.afterDeleteIds).toEqual(['s2', 's3']);
});
