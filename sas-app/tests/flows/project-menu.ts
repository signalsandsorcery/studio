import { expect, type Page } from '@playwright/test';

/** On the Web a file is imported, and Open shows the songs of this browser, which Desktop calls Switch Project. */
const ON_THE_WEB: Record<string, string> = { 'Open...': 'Import .sasplay file...', 'Switch Project...': 'Open...' };

// The renderer is shared. Native file dialogs and browser prompts belong to the calling fixture.
export async function projectCommand(page: Page, name: 'Save' | 'Save As...' | 'Export as One File...' | 'Open...' | 'Switch Project...') {
  await page.getByTitle('Project options', { exact: true }).click();
  await expect(page.getByTestId('project-menu-new')).toBeVisible();
  const web = await page.getByTestId('project-menu-import-sasplay').isVisible();
  await page.getByRole('button', { name: (web && ON_THE_WEB[name]) || name, exact: true }).click();
}

export async function expectProjectTitle(page: Page, title: string) {
  const menu = page.getByTitle('Project options', { exact: true });
  await menu.click();
  await expect(page.getByText('Current Project', { exact: true }).locator('..')).toContainText(title);
  await menu.click();
}

/** The dialog that asks for the name of a new project. */
export async function nameNewProject(page: Page, name: string) {
  const dialog = page.getByTestId('new-project-modal');
  await dialog.getByTestId('new-project-name-input').fill(name);
  await dialog.getByRole('button', { name: 'Create Project' }).click();
  await expect(dialog).toHaveCount(0);
}
