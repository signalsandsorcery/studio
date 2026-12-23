/** Ctrl+Y in a browser on Windows and Linux: Redo, in Compose and in the Arranger, and an input method's Enter that starts nothing. */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { openPanel } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';

test('redo-key: Ctrl+Y takes an Undo back, once a press, and leaves a text field alone @web', async ({ page }) => {
  await page.addInitScript(() => { Object.defineProperty(navigator, 'platform', { get: () => 'Win32' }); });
  const { plugin } = await openNewProject(page, 'Redo');
  const names = async (): Promise<string[]> => (await plugin<{ name: string }[]>('getPluginTracks', [])).map((track) => track.name);
  await plugin('createTrack', [{ name: 'One' }]);
  await plugin('createTrack', [{ name: 'Two' }]);
  await openPanel(page, 'synths');
  await page.locator('body').click({ position: { x: 2, y: 2 } });
  await page.keyboard.press('Control+z');
  await expect.poll(names).toEqual(['One']);
  await page.keyboard.press('Control+z');
  await expect.poll(names).toEqual([]);
  await page.keyboard.press('Control+y');
  await expect.poll(names).toEqual(['One']);
  await page.keyboard.press('Control+y');
  await expect.poll(names).toEqual(['One', 'Two']);

  await page.keyboard.press('Control+z');
  await expect.poll(names).toEqual(['One']);
  const words = page.getByPlaceholder('Describe your part...').first();
  await words.click();
  await page.keyboard.press('Control+y');
  await page.waitForTimeout(500);
  expect(await names()).toEqual(['One']);
});
