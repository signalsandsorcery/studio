/** The controls of an effect on the master stand clear of the drawer they were opened from, and of its button. */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';

type Lab = { electronAPI: { masterMonitor: { applyPersisted(snapshot: unknown): Promise<{ success: boolean }> } } };

for (const [width, height] of [[1440, 900], [1024, 600], [390, 760]] as const) {
  test(`master effects at ${width} x ${height}: open controls cover no other effect, and not the MASTER FX button @web`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await bootstrapWorkstation(page);
    const fx = ['web-equalizer', 'web-compressor', 'web-delay', 'web-reverb', 'web-limiter-2'].map((pluginId) => ({ pluginId, enabled: true, params: {} }));
    expect(await page.evaluate((all) => (window as unknown as Lab).electronAPI.masterMonitor.applyPersisted({ version: 1, fx: all }), fx)).toMatchObject({ success: true });
    await page.getByTestId('master-fx-toggle').click();
    const chips = page.locator('[data-testid^="master-fx-edit-"]');
    await expect(chips).toHaveCount(5);
    const editor = page.getByTestId('web-fx-editor');
    for (let nth = 0; nth < 5; nth++) {
      await chips.nth(nth).click({ timeout: 3000 });            // the one before is still open
      await expect(editor).toBeVisible();
      const [over, drawer, toggle] = await Promise.all([editor, page.getByTestId('master-fx-drawer'), page.getByTestId('master-fx-toggle')].map(async (one) => (await one.boundingBox())!));
      expect(over.y, 'all of it is on the screen').toBeGreaterThanOrEqual(0);
      expect(over.y + over.height, 'above the drawer').toBeLessThanOrEqual(drawer.y);
      expect(over.y + over.height, 'above the button').toBeLessThanOrEqual(toggle.y);
    }
    await page.getByTestId('master-fx-toggle').click({ timeout: 3000 });
    await expect(page.getByTestId('master-fx-drawer')).toHaveCount(0);
    await expect(editor, 'its controls go with the drawer').toHaveCount(0);
  });
}
