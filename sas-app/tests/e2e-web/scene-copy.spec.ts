import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { exerciseSceneCopy } from '../flows/scene-copy';

test('a double click on Duplicate makes one copy with its tracks in the source order @web', async ({ page }) => {
  // The guest sign-up prompt would cover the controls after the reload.
  await page.addInitScript(() => { (window as unknown as { __E2E_TEST_MODE__: boolean }).__E2E_TEST_MODE__ = true; });
  const made = await page.evaluate(() => (window as unknown as { electronAPI: { binding: {
    newProject(options: { name: string }): Promise<{ success: boolean }>;
  } } }).electronAPI.binding.newProject({ name: 'Copy' }));
  expect(made.success).toBe(true);
  await page.reload();
  await exerciseSceneCopy(page);
});
