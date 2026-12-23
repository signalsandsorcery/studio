import { expect, restartApp, test } from './fixtures/electron-fixture';
import { apiReady, project } from '../flows/studio-page';
import { isolatedWithPlugins } from './isolated-profile';
import { compose, tool } from './tones';

/** The first look for plug-ins, in a profile that has never looked: this spec has to be the first of its run (STUDIO_PLUGIN_FLOWS=1). */

test.describe('The first plug-in scan in a disposable desktop profile', () => {
  test.skip(!isolatedWithPlugins, 'Dedicated isolated native runner with a plug-in scan required');
  test.setTimeout(120_000);

  test('a scan that a tool cancels ends, says how far it came, and goes on at the next start', async ({ page, electronApp }) => {
    await compose(page, name => name, []);
    const { path } = await project(page) as unknown as { path: string };
    await tool(page, 'project_save', {});
    await expect(page.getByRole('button', { name: 'Cancel scan' })).toBeVisible({ timeout: 40_000 });
    await tool(page, 'plugin_scan_cancel', {});
    await expect(page.getByText('Plugin scan cancelled')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('button', { name: 'Cancel scan' })).toHaveCount(0);

    const { newApp, newPage } = await restartApp(electronApp);
    try {
      await apiReady(newPage);
      await tool(newPage, 'project_open', { path });
      await expect(newPage.getByText('Plugin scan finished')).toBeVisible({ timeout: 60_000 });
    } finally {
      await newApp.close();
    }
  });
});
