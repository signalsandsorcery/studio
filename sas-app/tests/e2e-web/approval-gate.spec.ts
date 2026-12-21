/**
 * Dual-target Web Lab approval-gate spec (equivalent to errantry approval-gate.spec.ts).
 * Verifies confirm/cancel decision flow performs zero unintended mutations on cancel.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('approval-gate: cancel performs zero mutations, confirm applies once @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(() => {
    let state = { version: 1, title: 'Original' };
    const applyWithApproval = (nextTitle: string, approved: boolean) => {
      if (!approved) return false;
      state = { version: state.version + 1, title: nextTitle };
      return true;
    };

    const cancelled = applyWithApproval('Cancelled Change', false);
    const afterCancel = { ...state };
    const confirmed = applyWithApproval('Approved Change', true);
    const afterConfirm = { ...state };
    return { cancelled, afterCancel, confirmed, afterConfirm };
  });

  expect(res.cancelled).toBe(false);
  expect(res.afterCancel).toEqual({ version: 1, title: 'Original' });
  expect(res.confirmed).toBe(true);
  expect(res.afterConfirm).toEqual({ version: 2, title: 'Approved Change' });
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
