/**
 * Regression E2E spec: Bassline preset selection ('bass-sub-sine') persists across page reload.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import {
  assertNoErrorBoundary,
  launchStudio,
  mockGeminiContract,
} from './helpers/studio-harness';

async function expandBassAccordion(page: import('@playwright/test').Page) {
  const bassSection = page.getByTestId('accordion-section-bass');
  await expect(bassSection).toBeVisible();
  const headerBtn = bassSection
    .locator('[role="button"][aria-expanded], button[aria-expanded]')
    .first();
  if ((await headerBtn.getAttribute('aria-expanded')) === 'false') {
    await headerBtn.click();
  }
  return bassSection;
}

test('web-preset-reload: Bassline preset "bass-sub-sine" persists across reload @web', async ({ page }) => {
  await mockGeminiContract(page, {
    genre: 'funk',
    bpm: 108,
    bars: 8,
    key: { tonic: 'E', mode: 'minor' },
  });
  const errors = await launchStudio(page, { e2eTestMode: true });

  // Seed 8-bar minor funk contract
  const contractInput = page
    .locator('textarea, input[placeholder*="Describe"], input[placeholder*="prompt"]')
    .first();
  if (await contractInput.isVisible().catch(() => false)) {
    await contractInput.fill('8 bars minor funk');
    await contractInput.press('Enter');
  }

  const bassSection = await expandBassAccordion(page);
  const addBassBtn = bassSection
    .getByRole('button', { name: /^add (track|bassline)$/i })
    .first();
  await expect(addBassBtn).toBeVisible();
  await addBassBtn.click();

  const presetSelect = page.locator('select:has(option[value="bass-sub-sine"])').first();
  await expect(presetSelect).toBeVisible();
  await presetSelect.selectOption('bass-sub-sine');
  await expect(presetSelect).toHaveValue('bass-sub-sine');

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('body', { state: 'visible' });

  await expandBassAccordion(page);
  const presetSelectAfterReload = page
    .locator('select:has(option[value="bass-sub-sine"])')
    .first();
  await expect(presetSelectAfterReload).toBeVisible();
  await expect(presetSelectAfterReload).toHaveValue('bass-sub-sine');

  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
