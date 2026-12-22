import { expect, test } from './fixtures/electron-fixture';
import { exerciseSceneCopy } from '../flows/scene-copy';
import { isolated } from './isolated-profile';

test.describe('Scene copy in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('a double click on Duplicate makes one copy with its tracks in the source order', async ({ page }) => {
    const made = await page.evaluate(() => (window as unknown as { electronAPI: { binding: {
      newProject(): Promise<{ success: boolean }>;
    } } }).electronAPI.binding.newProject());
    expect(made.success).toBe(true);
    await page.reload();
    await exerciseSceneCopy(page);
  });
});
