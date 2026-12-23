import { expect, test } from './fixtures/electron-fixture';
import { expectProjectTitle } from '../flows/project-menu';
import { isolated } from './isolated-profile';

type Studio = { electronAPI: { binding: {
  newProject(options: { name: string }): Promise<{ success: boolean; projectName: string }>;
} } };

test.describe('New project name in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('newProject uses the name it is given, also after reload', async ({ page }) => {
    const made = await page.evaluate(() =>
      (window as unknown as Studio).electronAPI.binding.newProject({ name: 'Night Train' }));
    expect(made).toMatchObject({ success: true, projectName: 'Night Train' });
    await expectProjectTitle(page, 'Night Train');
    await page.reload();
    await expectProjectTitle(page, 'Night Train');
  });
});
