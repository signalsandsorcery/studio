/** Words typed in the Contract field and not sent: they belong to one scene of one song. */
import type { Page } from '@playwright/test';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { projectCommand } from '../flows/project-menu';
import { launchStudio } from './helpers/studio-harness';

type Binding = { newProject(params: { name: string }): Promise<{ projectId: string }>; openProject(id: string): Promise<{ success: boolean }> };
type Lab = { electronAPI: { binding: Binding; projectBinding: { getCurrentProject(): Promise<{ project: { id: string; activeSceneId: string } }> } } };
const make = (page: Page, name: string) => page.evaluate((title) => (window as unknown as Lab).electronAPI.binding.newProject({ name: title }), name);
const shown = (page: Page) => page.evaluate(async () => (await (window as unknown as Lab).electronAPI.projectBinding.getCurrentProject()).project);

test('words typed for one song never show in another whose scene has the same id, and come back with their own @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const field = page.getByTestId('contract-description-input');
  await make(page, 'First');
  const first = await shown(page);
  await expect(field).toBeVisible();
  await field.fill('slow and blue');
  await make(page, 'Second');
  const second = await shown(page);
  expect(second.id).not.toBe(first.id);
  expect(second.activeSceneId, 'the scenes of two songs share their id').toBe(first.activeSceneId);
  await expect(field).toHaveValue('');
  await page.evaluate((id) => (window as unknown as Lab).electronAPI.binding.openProject(id), first.id);
  await expect(field).toHaveValue('slow and blue');
  await page.reload();
  await expect(field).toHaveValue('slow and blue');
  await errors.assertClean();
});

test('words typed while no song is open yet belong to the song that is made then @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true, dismissModal: false });
  await page.waitForFunction(() => !!(window as unknown as Partial<Lab>).electronAPI?.binding);
  const field = page.getByTestId('contract-description-input');
  await field.fill('slow and blue');
  await make(page, 'First');
  await expect.poll(async () => (await shown(page)).id).not.toBe('browser-default');
  await page.waitForTimeout(1000);
  await expect(field).toHaveValue('slow and blue');
  await page.reload();
  await expect(field).toHaveValue('slow and blue');
  await errors.assertClean();
});

test('words that were not sent stay in the field when the song is saved under another name @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const field = page.getByTestId('contract-description-input');
  await field.fill('slow and blue');
  const before = (await shown(page)).id;
  await page.evaluate(() => { window.prompt = () => 'Another name'; });
  await projectCommand(page, 'Save As...');
  await expect.poll(async () => (await shown(page)).id).not.toBe(before);
  await page.waitForTimeout(1000);
  await expect(field).toHaveValue('slow and blue');
  await page.reload();
  await expect(field).toHaveValue('slow and blue');
  await errors.assertClean();
});
