/**
 * Regression E2E spec: Synth, Bassline, and Pad preset selections persist across page reload.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import type { Page } from '@playwright/test';
import { apiReady } from '../flows/studio-page';
import {
  assertNoErrorBoundary,
  launchStudio,
  mockGeminiContract,
} from './helpers/studio-harness';

interface PanelPresetCase {
  sectionTestId: string;
  addBtnRegex: RegExp;
  presetId: string;
}

const PANEL_CASES: readonly PanelPresetCase[] = [
  {
    sectionTestId: 'accordion-section-synths',
    addBtnRegex: /^add (track|synth)$/i,
    presetId: 'lead-bright-square',
  },
  {
    sectionTestId: 'accordion-section-bass',
    addBtnRegex: /^add (track|bassline)$/i,
    presetId: 'bass-sub-sine',
  },
  {
    sectionTestId: 'accordion-section-pads',
    addBtnRegex: /^add (track|pads?)$/i,
    presetId: 'pad-shimmer-air',
  },
];

async function expandAccordion(page: Page, sectionTestId: string) {
  const section = page.getByTestId(sectionTestId);
  await expect(section).toBeVisible();
  const headerBtn = section
    .locator('[role="button"][aria-expanded], button[aria-expanded]')
    .first();
  if ((await headerBtn.getAttribute('aria-expanded')) === 'false') {
    await headerBtn.click();
  }
  return section;
}

test('web-preset-reload: Synth, Bassline, and Pad presets persist across reload @web', async ({ page }) => {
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

  const activeCases: PanelPresetCase[] = [];
  for (const c of PANEL_CASES) {
    if ((await page.getByTestId(c.sectionTestId).count()) === 0) continue;
    activeCases.push(c);
    const section = await expandAccordion(page, c.sectionTestId);
    const addBtn = section.getByRole('button', { name: c.addBtnRegex }).first();
    await expect(addBtn).toBeVisible();
    await addBtn.click();
    await expect(section.getByTestId('web-synth-preset-picker')).toBeVisible();

    const engineSelect = section.getByTestId('web-synth-engine-select');
    if ((await engineSelect.count()) > 0) {
      await engineSelect.selectOption('web-synth');
      await expect(engineSelect).toHaveValue('web-synth');
    }

    const presetSelect = section.locator(`select:has(option[value="${c.presetId}"])`).first();
    await expect(presetSelect).toBeVisible();
    await presetSelect.selectOption(c.presetId);
    await expect(presetSelect).toHaveValue(c.presetId);
  }
  expect(activeCases.length).toBeGreaterThanOrEqual(1);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await apiReady(page);

  for (const c of activeCases) {
    const section = await expandAccordion(page, c.sectionTestId);
    const presetSelectAfterReload = section
      .locator(`select:has(option[value="${c.presetId}"])`)
      .first();
    await expect(presetSelectAfterReload).toBeVisible();
    await expect(presetSelectAfterReload).toHaveValue(c.presetId);
  }

  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
