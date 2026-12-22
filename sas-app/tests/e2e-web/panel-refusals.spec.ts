/**
 * What Web Studio has not built says so. Every panel opens without a message nobody asked for; a control that cannot
 * work on Web answers with words, and goes back to what is true.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation, studioStarted } from './helpers/studio-harness';
import { SYNTH } from '../flows/studio-page';

type Host = { electronAPI: { pluginHost: { invoke(plugin: string, method: string, args: unknown[]): Promise<unknown> } } };

test('panel-refusals: every panel opens quietly, and an unbuilt control says so @web', async ({ page }) => {
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(e.message));
  await bootstrapWorkstation(page);
  await studioStarted(page);
  await page.evaluate(
    (synth) => (window as unknown as Host).electronAPI.pluginHost.invoke(synth, 'addTrack', [{ name: 'Lead' }]),
    SYNTH,
  );

  const headers = page.locator('[data-testid^="accordion-header-"]');
  expect(await headers.count()).toBeGreaterThanOrEqual(8);
  const toast = page.getByTestId('browser-toast-item');
  for (const header of await headers.all()) {
    if ((await header.getAttribute('aria-expanded')) !== 'true') await header.click();
    await expect(header).toHaveAttribute('aria-expanded', 'true');
    await page.waitForTimeout(400); // Long enough for the panel's own reads and a dozen meter polls.
  }
  await expect(page.getByText('Plugin Error')).toHaveCount(0);
  await expect(toast).toHaveCount(0);

  // Ducking and motion are not built, so their controls are not offered at all.
  await expect(page.getByTestId('bus-sidechain-amount')).toHaveCount(0);
  await expect(page.getByTestId('bus-motion-amount')).toHaveCount(0);

  const loops = page.locator('[data-testid^="accordion-header-"]', { hasText: 'Loops' });
  if ((await loops.getAttribute('aria-expanded')) !== 'true') await loops.click();
  await page.getByTestId('import-sample-button').click();
  await expect(toast).toHaveCount(1);
  await expect(toast).toContainText('Importing a track or file: not available in Web Studio. Use the desktop app.');
  expect(problems).toEqual([]);
});
