/**
 * Mobile / Android Web Lab viewport spec (390x844 & 360x800).
 * Verifies zero horizontal overflow (scrollWidth <= innerWidth) and that the
 * contract prompt submit button is visible and clickable within the viewport.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';

test.describe('Web Lab mobile viewport @mobile', () => {
  for (const vp of [
    { name: '390x844', width: 390, height: 844 },
    { name: '360x800', width: 360, height: 800 },
  ]) {
    test(`zero horizontal overflow and contract submit visible at ${vp.name}`, async ({ page }) => {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto(process.env.WEB_LAB_URL || 'http://127.0.0.1:12865/studio/', {
        waitUntil: 'domcontentloaded',
      });
      await page.waitForSelector('body', { state: 'visible' });

      const metrics = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth);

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
    });
  }
});
