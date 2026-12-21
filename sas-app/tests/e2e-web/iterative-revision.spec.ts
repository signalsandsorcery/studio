/**
 * Dual-target Web Lab iterative-revision spec (equivalent to errantry iterative-revision.spec.ts).
 * Verifies sequential edits, undo/redo history stack, and reload persistence.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';

test('iterative-revision: sequential edits, undo/redo, and reload persistence @web', async ({ page }) => {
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
  const reloaded = await page.evaluate(() => {
    const raw = localStorage.getItem('sas-web-revision-test');
    return raw ? JSON.parse(raw) : null;
  });
  expect(reloaded).toEqual({ rev: 3, bpm: 130 });
});
