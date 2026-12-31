/** The same project in two tabs: the tab that is behind says so at once, and one press brings it up to date. */
import type { Page } from '@playwright/test';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { projectCommand } from '../flows/project-menu';
import { launchStudio } from './helpers/studio-harness';

const SYNTH = '@signalsandsorcery/synth-generator';
const add = (page: Page, name: string) => page.evaluate(([plugin, track]) => window.electronAPI.pluginHost
  .invoke(plugin, 'createTrack', [{ name: track }]).then(() => 'saved', (error: Error) => error.message), [SYNTH, name]);
const names = (page: Page) => page.evaluate(async (plugin) => (await window.electronAPI.pluginHost
  .invoke(plugin, 'getPluginTracks', []) as { name: string }[]).map((track) => track.name), SYNTH);

test('a tab that is behind says so before the musician edits in it, and loads the latest @web', async ({ webContext }) => {
  const first = await webContext.newPage();
  await launchStudio(first, { e2eTestMode: true });
  expect(await add(first, 'One')).toBe('saved');
  const second = await webContext.newPage();
  await launchStudio(second, { e2eTestMode: true });
  const notice = (page: Page) => page.getByTestId('other-tab-notice');
  await expect(notice(first)).toHaveCount(0);

  expect(await add(first, 'Two')).toBe('saved');
  await expect(notice(second)).toContainText('This project changed in another tab');
  await expect(notice(first)).toHaveCount(0);
  expect(await add(second, 'Lost')).toContain('changed in another tab');

  await notice(second).getByRole('button', { name: 'Load the latest' }).click();
  await expect(notice(second)).toHaveCount(0);
  await expect.poll(() => names(second).catch(() => [])).toEqual(['One', 'Two']);
  expect(await add(second, 'Three')).toBe('saved');
  await expect(notice(first)).toBeVisible();
});

test('Play says that another tab plays too, and stops neither @web', async ({ webContext }) => {
  const first = await webContext.newPage();
  await launchStudio(first, { e2eTestMode: true });
  const second = await webContext.newPage();
  await launchStudio(second, { e2eTestMode: true });
  const play = (page: Page) => page.evaluate(() => window.electronAPI.deck.play());
  const said = (page: Page) => page.getByTestId('browser-toast-item').filter({ hasText: 'Two tabs are playing' });
  await play(first);
  await play(second);
  await expect(said(second)).toBeVisible();
  await expect(said(first)).toHaveCount(0);
  for (const page of [first, second]) {
    expect(await page.evaluate(async () => (await window.electronAPI.deck.getState()).deck?.playing)).toBe(true);
  }
});

test('a song made in another tab is in the list of songs at once @web', async ({ webContext }) => {
  const first = await webContext.newPage();
  await launchStudio(first, { e2eTestMode: true });
  const second = await webContext.newPage();
  await launchStudio(second, { e2eTestMode: true });
  await second.setViewportSize({ width: 360, height: 800 });
  await projectCommand(second, 'Switch Project...');
  await expect(second.getByText('Made elsewhere')).toHaveCount(0);
  await first.evaluate(() => (window.electronAPI.binding as unknown as { newProject(params: { name: string }): Promise<unknown> }).newProject({ name: 'Made elsewhere' }));
  await expect(second.getByText('Made elsewhere').first()).toBeVisible();
  // Its name can be read, also on a phone, whatever else the row says.
  const [name, row] = [second.locator('.project-selector-row .project-name').filter({ hasText: 'Made elsewhere' }), second.locator('.project-selector-row').filter({ hasText: 'Made elsewhere' })];
  expect(await name.evaluate((one) => one.scrollWidth - one.clientWidth), 'the whole name').toBeLessThanOrEqual(1);
  await expect(row).not.toContainText('File missing');
});
