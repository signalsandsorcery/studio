import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { launchStudio } from './helpers/studio-harness';

// Add Track in a folded panel opens it. A musician who opens it by hand before the track is there must not see it fold.
test('a panel opened by hand while Add Track is working stays open @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  await page.getByTestId('contract-description-input').fill('4 bars minor funk 120 bpm');
  await page.getByTestId('contract-description-submit').click();
  await expect(page.getByTestId('chord-display')).toBeVisible({ timeout: 30000 });

  const section = page.getByTestId('accordion-section-drums');
  const header = section.locator('[aria-expanded]').first();
  const add = section.getByRole('button', { name: /^add\b/i }).first();
  // Drums opens by itself once the scene is described.
  await expect(header).toHaveAttribute('aria-expanded', 'true');
  await header.click();
  await expect(header).toHaveAttribute('aria-expanded', 'false');
  await expect(add).toBeEnabled();
  // Both presses in one go, so the track cannot arrive between them.
  const headerNode = await header.elementHandle();
  await add.evaluate((button, node) => { (button as HTMLElement).click(); (node as HTMLElement).click(); }, headerNode);

  const prompt = section.locator('textarea:visible,input[placeholder*="Describe"]:visible').first();
  await expect(prompt).toBeVisible({ timeout: 15000 });
  await expect.poll(() => header.getAttribute('aria-expanded'), { intervals: [500, 500, 500], timeout: 5000 }).toBe('true');
  await page.waitForTimeout(1000);
  await expect(header).toHaveAttribute('aria-expanded', 'true');
  await errors.assertClean();
});
