import { expect, type Page } from '@playwright/test';

// The renderer is shared. Native file dialogs and browser prompts belong to the calling fixture.
export async function projectCommand(page: Page, name: 'Save' | 'Save As...' | 'Open...' | 'Switch Project...') {
  await page.getByTitle('Project options', { exact: true }).click();
  await page.getByRole('button', { name, exact: true }).click();
}

export async function expectProjectTitle(page: Page, title: string) {
  const menu = page.getByTitle('Project options', { exact: true });
  await menu.click();
  await expect(page.getByText('Current Project', { exact: true }).locator('..')).toContainText(title);
  await menu.click();
}
