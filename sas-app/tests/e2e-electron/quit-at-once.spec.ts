import { join } from 'node:path';
import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { apiReady, openPanel, project } from '../flows/studio-page';
import { resetDisposableDir } from './fixtures/disposable-dir';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { allow, compose, PARTS, tool } from './tones';

/** Quit in the same moment as the last change: it is in the song when Studio starts again. */

async function start(): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({
    args: [join(__dirname, '../../dist/main/index.js')],
    env: { ...process.env as Record<string, string>, NODE_ENV: 'production', ELECTRON_DISABLE_SINGLE_INSTANCE: 'true' },
  });
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  await apiReady(page);
  await allow(app);
  return { app, page };
}

test.describe('Quit at once, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(170_000);
  // Its folder is one that the tests after it may empty.
  test.beforeAll(async () => { if (process.env.LAB_DATA_DIR) await resetDisposableDir(process.env.LAB_DATA_DIR); });

  // eslint-disable-next-line no-empty-pattern -- Playwright wants the braces
  test('the last words, note and name are kept, however soon Quit comes', async ({}, info) => {
    let { app, page } = await start();
    const { sceneId } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await tool(page, 'project_save', {});
    const { path } = await project(page) as unknown as { path: string };
    const synths = (on: Page) => on.getByTestId('accordion-section-synths').getByTestId('sdk-track-row-wrapper').first();
    const grid = async (on: Page) => {
      await openPanel(on, 'synths');
      const row = synths(on);
      if (await row.getByTestId('sdk-pr-grid').isVisible()) return;
      await row.getByTestId('sdk-plugin-button').click();
      await row.getByTestId('sdk-drawer-tab-edit').click();
      await expect(row.getByTestId('sdk-pr-grid')).toBeVisible();
    };
    const name = (on: Page) => on.locator(`[data-testid="vertical-scene-nav-scene"][data-scene-id="${sceneId}"]`).getByPlaceholder('Scene Name');
    const changes: readonly (readonly [string, (on: Page) => Promise<void>, (on: Page) => Promise<void>, (on: Page) => Promise<unknown>])[] = [
      ['the words that describe a part', on => openPanel(on, 'synths'), on => synths(on).getByTestId('sdk-prompt-input').pressSequentially('warm'), on => synths(on).getByTestId('sdk-prompt-input').inputValue()],
      ['a drawn note', grid, on => synths(on).getByTestId('sdk-pr-grid').click({ position: { x: 160, y: 60 } }), on => synths(on).getByTestId('sdk-pr-note').count()],
      ['a scene\'s name', on => openPanel(on, 'scenes'), async on => { await name(on).click(); await name(on).fill('Evening'); }, on => name(on).inputValue()],
    ];
    const lost: string[] = [];
    for (const [what, open, change, shown] of changes) {
      await open(page);
      if (what === 'a drawn note') await expect.poll(() => shown(page)).toBeGreaterThan(0);
      const before = await shown(page);
      await change(page);
      const [now] = await Promise.all([shown(page), app.evaluate(({ app: studio }) => { setTimeout(() => studio.quit(), 0); })]);
      await app.waitForEvent('close', { timeout: 30_000 });
      ({ app, page } = await start());
      await tool(page, 'project_open', { path });
      await page.reload();
      await apiReady(page);
      await open(page);
      let after: unknown;
      for (let round = 0; round < 15 && JSON.stringify(after = await shown(page).catch(() => undefined)) !== JSON.stringify(now); round++) await page.waitForTimeout(200);
      expect(now, `${what} is changed`).not.toEqual(before);
      if (JSON.stringify(after) !== JSON.stringify(now)) lost.push(`${what}: ${JSON.stringify({ before, now, after })}`);
    }
    await app.close();
    expect(lost, 'changes that were lost').toEqual([]);
  });
});
