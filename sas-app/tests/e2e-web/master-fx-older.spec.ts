/** The effects that somebody listens through, as they were saved before the newer ones came. */
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';

test('master-fx: an open drawer shows a chain that is put back, and names the older effects @web', async ({ page }) => {
  await bootstrapWorkstation(page);
  await page.getByTestId('master-fx-toggle').click();
  await expect(page.getByTestId('master-fx-drawer')).toBeVisible();
  await expect(page.getByTestId('master-fx-chips')).toHaveCount(0);
  await page.evaluate(async () => {
    const { masterMonitor } = (window as unknown as { electronAPI: { masterMonitor: { applyPersisted(chain: unknown): Promise<unknown> } } }).electronAPI;
    await masterMonitor.applyPersisted({ fx: [{ pluginId: 'web-compressor', enabled: true }, { pluginId: 'web-compressor-2', enabled: true }] });
  });
  await expect(page.getByTestId('master-fx-edit-0')).toHaveText('Compressor (older)');
  await expect(page.getByTestId('master-fx-edit-1')).toHaveText('Compressor');
  // The whole name can be read.
  expect(await page.getByTestId('master-fx-edit-0').evaluate((chip) => chip.scrollWidth <= chip.clientWidth)).toBe(true);
});
