/** The list of songs over the page: the keyboard stays in it, and Escape in a name leaves the name, not the list. */
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';

test('the list of songs keeps Tab, and Escape leaves the name of a song before the list @web', async ({ page }) => {
  await bootstrapWorkstation(page);
  // The list shows the songs that are not open.
  await page.evaluate(async () => {
    const { binding } = (window as unknown as { electronAPI: { binding: { newProject(o: { name: string }): Promise<unknown> } } }).electronAPI;
    await binding.newProject({ name: 'Dawn' });
    await binding.newProject({ name: 'Dusk' });
  });
  await page.getByTitle('Project options').click();
  await page.getByTestId('project-menu-open').click();
  const list = page.getByTestId('project-list-dialog');
  await expect(list).toBeVisible();
  const inList = () => list.evaluate((dialog) => dialog.contains(document.activeElement));
  await expect.poll(inList).toBe(true);
  for (let n = 0; n < 25; n++) {
    await page.keyboard.press(n < 15 ? 'Tab' : 'Shift+Tab');
    expect(await inList(), `after key ${n + 1}`).toBe(true);
  }
  await list.getByRole('button', { name: /rename/i }).first().click();
  const name = list.getByTestId(/^project-selector-rename-input-/);
  await expect(name).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(name).toHaveCount(0);
  await expect(list).toBeVisible();
  await expect.poll(inList).toBe(true);
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
});
