/** What a musician does with the page around the music: the list of projects, the order of the panels, the Arranger's clipboard, links and messages. */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { apiReady, openPanel, project } from '../flows/studio-page';
import { projectCommand } from '../flows/project-menu';
import { openNewProject } from './helpers/page-host';
import { startArrangement } from './helpers/studio-harness';
import { onlyOnDesktop } from './helpers/web-surface';

type Arranged = Window & { electronAPI: { arrangement: { 
  getView(): Promise<{ data: { doc: { instances: Record<string, unknown> } } }>;
  clipboardGet(): Promise<{ data: { label: string } | null }>;
  clipboardSet(clipboard: { label: string } | null): Promise<unknown>;
} } };
const reload = async (page: Page) => { await page.reload(); await apiReady(page); };

test('page actions: a project taken off the list is gone after a reload, and the open one keeps its tracks @web', async ({ page }) => {
  await openNewProject(page, 'Old sketch');
  const kept = await openNewProject(page, 'Keeper');
  await kept.plugin('createTrack', [{ name: 'Melody' }]);
  const { id } = await project(page);
  const row = (name: string) => page.locator('.project-selector-row').filter({ hasText: name });
  await projectCommand(page, 'Switch Project...');
  await expect(row('Old sketch')).toBeVisible();
  await row('Old sketch').getByTitle('Remove from list').click();
  await expect(row('Old sketch')).toHaveCount(0);
  await reload(page);
  expect((await project(page)).id).toBe(id);
  await openPanel(page, 'synths');
  await expect(page.getByTestId('sdk-track-row-wrapper')).toContainText('Melody');
  await projectCommand(page, 'Switch Project...');
  await expect(page.getByText('Switch Project', { exact: true })).toBeVisible();
  await expect(page.locator('.project-selector-loading')).toHaveCount(0);
  await expect(row('Old sketch')).toHaveCount(0);
});

test('page actions: another song is opened from the list, with its own tracks @web', async ({ page }) => {
  const first = await openNewProject(page, 'First song');
  await first.plugin('createTrack', [{ name: 'Melody' }]);
  const { id } = await project(page);
  await openNewProject(page, 'Second song');
  await projectCommand(page, 'Switch Project...');
  const row = page.locator('.project-selector-row').filter({ hasText: 'First song' });
  await expect(row).not.toContainText('File missing');
  await row.locator('.project-selector-row-btn').click();
  await expect.poll(async () => (await project(page)).id).toBe(id);
  await openPanel(page, 'synths');
  await expect(page.getByTestId('sdk-track-row-wrapper')).toContainText('Melody');
});

test('page actions: a panel moved up in Settings stands above its neighbour, also after a reload @web', async ({ page }) => {
  await openNewProject(page, 'Order');
  const order = () => page.locator('[data-testid="accordion-section-synths"], [data-testid="accordion-section-drums"]')
    .evaluateAll(all => all.map(one => one.getAttribute('data-testid')!.replace('accordion-section-', '')));
  await expect.poll(order).toEqual(['drums', 'synths']);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('openSettings', { detail: { section: 'Manage Plugins' } })));
  await page.getByTestId('plugin-move-up-@signalsandsorcery/synth-generator').click();
  await page.getByTestId('settings-done').click();
  await expect.poll(order).toEqual(['synths', 'drums']);
  await reload(page);
  await expect.poll(order).toEqual(['synths', 'drums']);
});

test('page actions: a section copied in the Arranger is one clipboard for the page and its API, and its paste is saved @web', async ({ page }) => {
  onlyOnDesktop('The timeline', 'menus-and-keys.spec.ts');
  const { plugin } = await openNewProject(page, 'Copy');
  await plugin('createTrack', [{ name: 'Melody' }]);
  await startArrangement(page);
  const blocks = page.getByTestId('arrangement-pane').locator('[data-sas-part="instance"]');
  await blocks.first().click();
  await page.keyboard.press('ControlOrMeta+c');
  await expect(page.getByTestId('arrangement-clipboard')).toBeVisible();
  const label = page.getByTestId('arrangement-clipboard');
  const copied = await page.evaluate(async () => (await (window as unknown as Arranged).electronAPI.arrangement.clipboardGet()).data);
  await expect(label).toContainText(copied!.label);
  const hold = (clipboard: { label: string } | null) => page.evaluate(clip => (window as unknown as Arranged).electronAPI.arrangement.clipboardSet(clip), clipboard);
  await hold(null);
  await expect(label).toHaveCount(0);
  await hold(copied);
  await expect(label).toBeVisible();
  await blocks.first().click();
  await page.keyboard.press('ControlOrMeta+v');
  await expect(blocks).toHaveCount(2);
  await reload(page);
  expect(await page.evaluate(async () => Object.keys((await (window as unknown as Arranged).electronAPI.arrangement.getView()).data.doc.instances).length)).toBe(2);
});

test('page actions: a link in Settings opens its page in a new tab, and Studio stays @web', async ({ page }) => {
  const context = page.context();
  await context.route('https://signalsandsorcery.com/**', route => route.fulfill({ contentType: 'text/html', body: 'the policy' }));
  await openNewProject(page, 'Links');
  const policy = page.getByRole('button', { name: 'Privacy Policy' });
  // Right after the reload nobody may listen for this yet.
  await expect(async () => {
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('openSettings', { detail: { section: 'About' } })));
    await expect(policy).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 20000 });
  const opened = context.waitForEvent('page');
  await policy.click();
  await expect(await opened).toHaveURL('https://signalsandsorcery.com/privacy-policy/');
  await expect(policy).toBeVisible();
});

test('page actions: a panel says what it did in a message on the page @web', async ({ page }) => {
  const { plugin } = await openNewProject(page, 'Message');
  const { id } = await plugin<{ id: string }>('createTrack', [{ name: 'Melody' }]);
  await plugin('writeMidiClip', [id, { notes: [{ startBeat: 0, durationBeats: 1, pitch: 60, velocity: 100 }] }]);
  await reload(page);
  await openPanel(page, 'synths');
  await page.getByTitle('Duplicate track with different preset').click();
  await expect(page.getByText('Track duplicated')).toBeVisible();
  await expect(page.getByTestId('sdk-track-row-wrapper')).toHaveCount(2);
});
