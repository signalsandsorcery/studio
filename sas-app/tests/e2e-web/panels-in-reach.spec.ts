import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { reachAPanel } from '../flows/panels-in-reach';
import { openNewProject } from './helpers/page-host';

/** Beside the open arranger and the open list of scenes the panels had no room at all, and nothing scrolled to them. */
test('with the arranger open and the scenes unfolded, a panel is scrolled to, opened and used @web', async ({ page }) => {
  await page.setViewportSize({ width: 1525, height: 960 });
  const { plugin } = await openNewProject(page, 'In reach');
  expect((await plugin<{ id: string }>('createTrack', [{ name: 'Lead' }])).id).toBeTruthy();
  await page.getByRole('button', { name: 'Show arranger' }).click();
  await reachAPanel(page);
});
