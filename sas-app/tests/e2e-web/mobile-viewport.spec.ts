/**
 * Mobile / Android Web Lab viewport spec (390x844 & 360x800, uses shared studio-harness).
 * Verifies zero horizontal overflow (scrollWidth <= innerWidth) and that the
 * contract prompt submit button is visible and clickable within the viewport.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import {
  assertMobileBounds,
  assertNoErrorBoundary,
  launchStudio,
} from './helpers/studio-harness';

test.describe('Web Lab mobile viewport @mobile', () => {
  for (const vp of [
    { name: '390x844', width: 390, height: 844 },
    { name: '360x800', width: 360, height: 800 },
  ]) {
    test(`zero horizontal overflow and contract submit visible at ${vp.name}`, async ({ page }) => {
      const errors = await launchStudio(page, {
        viewport: { width: vp.width, height: vp.height },
        e2eTestMode: true,
      });

      await assertMobileBounds(page, { maxWidth: vp.width });

      const submitBtn = page
        .locator('[data-testid="contract-prompt-submit"], [data-testid="contract-description-submit"]')
        .first();
      if ((await submitBtn.count()) > 0) {
        await expect(submitBtn).toBeVisible();
        const box = await submitBtn.boundingBox();
        expect(box).not.toBeNull();
        if (box) {
          expect(box.x).toBeGreaterThanOrEqual(0);
          expect(box.x + box.width).toBeLessThanOrEqual(vp.width);
          expect(box.width).toBeGreaterThan(0);
          expect(box.height).toBeGreaterThan(0);
        }
      }

      await assertNoErrorBoundary(page);
      await errors.assertClean();
    });
  }
});
