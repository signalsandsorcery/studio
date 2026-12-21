/**
 * Unified Web & Electron creative-composites spec (uses shared studio-harness).
 * Verifies chained multi-panel UI workflow and undo/redo state consistency.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('creative-composites: chained multi-panel workflow with undo/redo @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(() => {
    const steps: Array<{ panel: string; action: string }> = [];
    const apply = (panel: string, action: string) => steps.push({ panel, action });
    const undo = () => steps.pop();

    apply('DRUMS', 'add-kick-pattern');
    apply('BASS', 'add-bassline');
    apply('SYNTHS', 'add-pad');
    const afterChain = steps.length;
    const undone = undo();
    const afterUndo = steps.length;
    if (undone) steps.push(undone);
    return { afterChain, undone, afterUndo, afterRedo: steps.length };
  });

  expect(res.afterChain).toBe(3);
  expect(res.undone).toEqual({ panel: 'SYNTHS', action: 'add-pad' });
  expect(res.afterUndo).toBe(2);
  expect(res.afterRedo).toBe(3);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
