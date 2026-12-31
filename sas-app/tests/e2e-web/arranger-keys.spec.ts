/** The Arranger with the keyboard alone: sections are chosen, moved, added and removed, and the page says which one it is. */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { openNewProject } from './helpers/page-host';
import { onlyOnDesktop } from './helpers/web-surface';

onlyOnDesktop('The timeline', 'menus-and-keys.spec.ts');

test('Arranger: sections are chosen, moved and removed with the keyboard @web', async ({ page }) => {
  await openNewProject(page, 'Keys');
  await page.evaluate(async () => {
    const { projectBinding } = window.electronAPI as unknown as { projectBinding: { createScene(name: string): Promise<{ success: boolean }> } };
    for (const name of ['Verse', 'Chorus']) if (!(await projectBinding.createScene(name)).success) throw Error(`no scene ${name}`);
  });
  await page.getByRole('button', { name: 'Show arranger' }).press('Enter');
  await page.getByTestId('arrangement-start').press('Enter');
  const editor = page.getByRole('application', { name: 'Arrangement' });
  await expect(editor).toBeVisible();
  const sections = editor.locator('[data-sas-part="instance"]');
  const order = () => sections.evaluateAll((all) => all.map((one) => ({ id: one.getAttribute('data-instance-id'), x: one.getBoundingClientRect().x }))
    .sort((a, b) => a.x - b.x).map(({ id }) => id));
  const said = editor.locator('[data-sas-part="spoken-selection"]');
  await expect(sections).toHaveCount(3);
  const [first, second, third] = await order();

  await editor.focus();
  await page.keyboard.press('ArrowRight');
  await expect(said).toHaveText(/section 1 of 3/);
  await page.keyboard.press('Alt+ArrowRight');
  await expect(said).toHaveText(/section 2 of 3/);
  await expect.poll(order).toEqual([second, first, third]);
  await page.keyboard.press('Shift+ArrowRight');
  await expect(said).toHaveText(/^2 sections/);
  await page.keyboard.press('Delete');
  await expect.poll(order).toEqual([second]);
  await page.getByTestId('arrangement-undo').press('Enter');
  await expect.poll(order).toEqual([second, first, third]);

  await editor.locator('[data-sas-part="palette-scene"]').first().press('Enter');
  await expect(sections).toHaveCount(4);

  await page.keyboard.press('ControlOrMeta+/');
  const list = page.getByTestId('keyboard-shortcuts');
  await expect(list.getByRole('region', { name: 'In the Arranger' })).toContainText('Move the chosen sections');
  await page.keyboard.press('Escape');
  await expect(list, 'Escape closes the list from inside the Arranger too').toHaveCount(0);
  await expect(editor.locator(':focus'), 'and the focus is back where it was').toHaveCount(1);
});
