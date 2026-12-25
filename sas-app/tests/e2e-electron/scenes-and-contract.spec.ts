import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { type Studio, tool } from './tones';

test.describe('Scenes and Contract, both open, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('the title that is pressed folds its own section, and the other one stays as it is', async ({ page }) => {
    expect((await page.evaluate(() => (window as unknown as Studio).electronAPI.binding.newProject())).success).toBe(true);
    const { sceneId } = await tool(page, 'scene_create', { name: 'Verse' });
    await tool(page, 'scene_activate', { sceneId });
    const title = (id: string) => page.getByTestId(`accordion-header-${id}`);
    const open = () => Promise.all(['scenes', 'chords'].map((id) => title(id).getAttribute('aria-expanded')));
    await expect.poll(open, 'a new song has both open').toEqual(['true', 'true']);
    await title('scenes').click();
    await expect.poll(open).toEqual(['false', 'true']);
    await expect(page.getByTestId('contract-description-input')).toBeVisible();
    await title('scenes').click();
    await expect.poll(async () => (await open())[0]).toBe('true');
  });
});
