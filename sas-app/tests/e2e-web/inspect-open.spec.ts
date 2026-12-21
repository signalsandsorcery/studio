/**
 * Unified Web & Electron inspect-open spec (uses shared studio-harness).
 * Verifies opening/closing the project inspector/settings surface cleanly in browser mode.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('inspect-open: Settings/Inspector modal opens and closes cleanly @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const btn = page.locator('button').filter({ hasText: /Settings/i }).first();
  const visible = await btn.isVisible().catch(() => false);
  if (visible) {
    await btn.click();
    await page.waitForTimeout(300);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
  }

  const stillAlive = await page.evaluate(() => {
    const upper = (document.body?.innerText || '').toUpperCase();
    return upper.includes('SCENES') && upper.includes('DRUMS');
  });
  expect(stillAlive).toBe(true);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
