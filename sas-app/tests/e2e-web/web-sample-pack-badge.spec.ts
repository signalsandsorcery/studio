/**
 * Unified Web Studio E2E spec: BrowserSamplePackStatusBadge in Drums panel
 * renders 'Synth fallback (0 KB)' without overflow/clipping at 1440x900 and 390x844.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import {
  assertMobileBounds,
  assertNoErrorBoundary,
  launchStudio,
} from './helpers/studio-harness';

test('web-sample-pack-badge: Drums pack status badge fits cleanly at 1440x900 and 390x844 @web @mobile', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const errors = await launchStudio(page, { e2eTestMode: true });

  const drumsSection = page.getByTestId('accordion-section-drums');
  await expect(drumsSection).toBeVisible();
  const headerBtn = drumsSection
    .locator('[role="button"][aria-expanded], button[aria-expanded]')
    .first();
  if ((await headerBtn.getAttribute('aria-expanded')) === 'false') {
    await headerBtn.click();
  }

  const badge = page.getByTestId('web-sample-pack-status-badge');
  await expect(badge).toBeVisible();
  await expect(badge).toContainText('Synth fallback (0 KB)');

  const desktopBox = await badge.boundingBox();
  expect(desktopBox).not.toBeNull();
  expect(desktopBox!.x).toBeGreaterThanOrEqual(0);
  expect(desktopBox!.x + desktopBox!.width).toBeLessThanOrEqual(1440);
  await assertMobileBounds(page, { maxWidth: 1440 });

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(badge).toBeVisible();
  await expect(badge).toContainText('Synth fallback (0 KB)');

  const mobileBox = await badge.boundingBox();
  expect(mobileBox).not.toBeNull();
  expect(mobileBox!.x).toBeGreaterThanOrEqual(0);
  expect(mobileBox!.x + mobileBox!.width).toBeLessThanOrEqual(390);
  await assertMobileBounds(page, { maxWidth: 390 });

  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
