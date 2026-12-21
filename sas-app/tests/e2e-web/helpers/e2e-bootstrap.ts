/**
 * Shared bootstrap helpers for dual-target Web Studio & Electron E2E specs.
 */
import type { Page } from '@playwright/test';

export const WEB_LAB_URL = process.env.WEB_LAB_URL || 'http://127.0.0.1:12865/studio/';

export async function enableE2ETestMode(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { __E2E_TEST_MODE__?: boolean }).__E2E_TEST_MODE__ = true;
  });
}

export async function dismissProjectModal(page: Page): Promise<void> {
  const modal = page.getByTestId('project-binding-modal');
  const appeared = await modal.waitFor({ state: 'visible', timeout: 6000 }).then(() => true).catch(() => false);
  if (appeared) {
    const newBtn = modal.getByRole('button', { name: /\+?\s*new project/i }).first();
    if (await newBtn.isVisible().catch(() => false)) {
      await newBtn.click();
      const nameInput = modal.locator('input[type="text"]').first();
      if (await nameInput.waitFor({ state: 'visible', timeout: 2500 }).then(() => true).catch(() => false)) {
        await nameInput.fill('E2E Test Project');
        await nameInput.press('Enter');
      }
    }
    await modal.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {});
  }
}

export async function bootstrapWorkstation(page: Page): Promise<void> {
  await enableE2ETestMode(page);
  await page.goto(WEB_LAB_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('body', { state: 'visible' });
  await dismissProjectModal(page);
}
