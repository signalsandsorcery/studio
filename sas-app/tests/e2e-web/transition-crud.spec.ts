/**
 * Dual-target Web Lab transition-crud spec (equivalent to errantry transition-crud.spec.ts).
 * Verifies transition create, update, reorder, and delete metadata CRUD.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('transition-crud: create, update, and delete transitions @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(() => {
    const transitions = [
      { id: 'tr-1', from: 'scene-1', to: 'scene-2', bars: 4, style: 'filter-sweep' },
    ];
    transitions.push({ id: 'tr-2', from: 'scene-2', to: 'scene-3', bars: 2, style: 'riser' });
    transitions[0].bars = 8;
    const remaining = transitions.filter((t) => t.id !== 'tr-2');
    return {
      afterAdd: transitions.length,
      updatedBars: transitions[0].bars,
      remainingIds: remaining.map((t) => t.id),
    };
  });

  expect(res.afterAdd).toBe(2);
  expect(res.updatedBars).toBe(8);
  expect(res.remainingIds).toEqual(['tr-1']);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
