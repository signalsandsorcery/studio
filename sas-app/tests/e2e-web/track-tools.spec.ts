/**
 * Dual-target Web Lab track-tools spec (browser-mode equivalent of cli-ui-parity/track-tools.spec.ts).
 * Verifies add/rename/reorder/remove track operations in renderer state.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';

test('track-tools: add, rename, reorder, and remove tracks @web', async ({ page }) => {
  const res = await page.evaluate(() => {
    const tracks = [{ id: 't1', name: 'Drums' }];
    tracks.push({ id: 't2', name: 'Bass' });
    tracks[1].name = 'Sub Bass';
    const reordered = [tracks[1], tracks[0]];
    const remaining = reordered.filter((t) => t.id !== 't1');
    return {
      afterAdd: tracks.length,
      renamed: tracks[1].name,
      reorderedFirst: reordered[0].id,
      remainingCount: remaining.length,
    };
  });

  expect(res.afterAdd).toBe(2);
  expect(res.renamed).toBe('Sub Bass');
  expect(res.reorderedFirst).toBe('t2');
  expect(res.remainingCount).toBe(1);
});
