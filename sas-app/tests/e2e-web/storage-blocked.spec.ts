/** A browser can keep a page from saving. Studio keeps songs in the browser, so it says so and never opens to lose them. */
import type { Page } from '@playwright/test';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { apiReady } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';

type Lab = Window & { allowSaving?: boolean; electronAPI: { masterMonitor: { loadFx(id: string): Promise<{ success: boolean; error?: string }> } } };

const toasts = (page: Page) => page.getByTestId('browser-toast-item');

test('storage blocked: the page says why Studio does not open, and opens once it is allowed @web', async ({ page }) => {
  await page.addInitScript(() => {
    if (sessionStorage.getItem('allowed')) return;
    Object.defineProperty(window, 'localStorage', { configurable: true, get: () => {
      throw new DOMException("Failed to read the 'localStorage' property from 'Window': Access is denied for this document.", 'SecurityError');
    } });
  });
  await page.reload();
  const notice = page.getByTestId('storage-blocked');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('does not let this page keep anything');
  await page.evaluate(() => sessionStorage.setItem('allowed', 'yes'));
  await notice.getByRole('button', { name: 'Reload' }).click();
  await apiReady(page);
  await expect(notice).toHaveCount(0);
});

test('storage blocked: a refused change says so in plain words, a master effect too @web', async ({ page }) => {
  await page.addInitScript(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function setItem(this: Storage, key: string, value: string) {
      if (this === localStorage && (window as Lab).allowSaving === false) throw new DOMException('The operation is insecure.', 'SecurityError');
      set.call(this, key, value);
    };
  });
  const { plugin } = await openNewProject(page, 'Blocked');
  await page.evaluate(() => { (window as Lab).allowSaving = false; });
  await plugin('createTrack', [{ name: 'Lead' }]).catch(() => undefined);
  await expect(toasts(page).first()).toContainText("Your browser doesn't let this page save");
  expect(await plugin<unknown[]>('getPluginTracks', [])).toEqual([]);

  await page.reload();
  await apiReady(page);
  await page.evaluate(() => { (window as Lab).allowSaving = false; });
  await expect(toasts(page)).toHaveCount(0);
  const effect = await page.evaluate(() => (window as Lab).electronAPI.masterMonitor.loadFx('web-reverb'));
  expect(effect).toMatchObject({ success: false, error: expect.stringContaining("Your browser doesn't let this page save") });
  await expect(toasts(page).first()).toContainText('Not saved');
});
