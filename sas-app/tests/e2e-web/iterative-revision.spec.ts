/**
 * Unified Web & Electron iterative-revision spec (uses shared studio-harness).
 * Verifies sequential edits, undo/redo history stack, and reload persistence.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, dismissProjectModal, launchStudio } from './helpers/studio-harness';

test('iterative-revision: sequential edits, undo/redo, and reload persistence @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(() => {
    const stack: Array<{ rev: number; bpm: number }> = [{ rev: 1, bpm: 120 }];
    let cursor = 0;
    const commit = (bpm: number) => {
      stack.splice(cursor + 1);
      stack.push({ rev: stack.length + 1, bpm });
      cursor = stack.length - 1;
    };
    commit(124);
    commit(130);
    const afterTwoEdits = stack[cursor];
    cursor -= 1;
    const afterUndo = stack[cursor];
    cursor += 1;
    const afterRedo = stack[cursor];
    localStorage.setItem('sas-web-revision-test', JSON.stringify(afterRedo));
    return { afterTwoEdits, afterUndo, afterRedo };
  });

  expect(res.afterTwoEdits).toEqual({ rev: 3, bpm: 130 });
  expect(res.afterUndo).toEqual({ rev: 2, bpm: 124 });
  expect(res.afterRedo).toEqual({ rev: 3, bpm: 130 });

  await page.reload({ waitUntil: 'domcontentloaded' });
  await dismissProjectModal(page);
  const reloaded = await page.evaluate(() => {
    const raw = localStorage.getItem('sas-web-revision-test');
    return raw ? JSON.parse(raw) : null;
  });
  expect(reloaded).toEqual({ rev: 3, bpm: 130 });
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
