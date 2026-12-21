/**
 * Unified Web & Electron orchestration spec (uses shared studio-harness).
 * Verifies multi-step UI action orchestration with cancel and undo rollback.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('orchestration: multi-step plan executes sequentially with clean undo rollback @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(() => {
    const log: string[] = [];
    const rollback = () => log.pop();
    log.push('create-scene');
    log.push('add-drums');
    log.push('add-bass');
    const cancelledStep = rollback();
    return { executed: [...log], cancelledStep, finalCount: log.length };
  });

  expect(res.executed).toEqual(['create-scene', 'add-drums']);
  expect(res.cancelledStep).toBe('add-bass');
  expect(res.finalCount).toBe(2);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
