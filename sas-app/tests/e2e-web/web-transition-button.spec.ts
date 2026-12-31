/**
 * Web makes its transitions in the Arranger, from sound, so the scene list has no button for a transition scene. A song that
 * has one (made on Desktop, or by a call of the page) still shows it.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { apiReady, project } from '../flows/studio-page';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

type Lab = { electronAPI: { projectBinding: { createTransitionScene(from: string, to: string, bars: number): Promise<{ success: boolean; error?: string }> } } };

test('web-transition-button: no button on Web, and a transition scene of a song shows and is kept @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  await page.getByRole('button', { name: 'Add Scene' }).click();
  await expect.poll(async () => (await project(page)).scenes.length).toBe(2);
  await expect(page.getByTestId('create-transition-btn')).toHaveCount(0);

  const [from, to] = (await project(page)).scenes.map(({ id }) => id);
  const made = await page.evaluate(([a, b]) => (window as unknown as Lab).electronAPI.projectBinding.createTransitionScene(a!, b!, 4), [from, to]);
  expect(made).toMatchObject({ success: true });
  for (const when of ['at once', 'after a reload']) {
    await expect(page.getByTestId('vertical-scene-nav-transition-badge'), when).toHaveCount(1);
    await expect(page.getByTestId('vertical-scene-nav-transition-badge'), when).toContainText('Transition');
    await expect(page.getByTestId('vertical-scene-nav-transition-subtitle'), when).toContainText('→');
    await page.reload();
    await apiReady(page);
  }
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
