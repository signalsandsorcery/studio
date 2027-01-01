import type { ElectronApplication, Page } from '@playwright/test';
import { project } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { compose, PARTS, tool } from './tones';

/**
 * A save that another program stops, because it holds a file of the project: the page says so, and that nothing is lost.
 * Only Windows lets a program do that, so the engine's message is given here, as it comes from the engine there.
 */
test.describe('A save that another program stops, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(120_000);

  const WORDS = "Another program is using this project's files, for example a virus scanner. Your changes are kept, and the next save tries again. To save now, use Save As.";
  const refuse = (app: ElectronApplication): Promise<void> => app.evaluate(async ({ app: studio }, file) => {
    const { createRequire } = process.getBuiltinModule('node:module');
    const { getSharedEngine } = createRequire(`${studio.getAppPath()}/package.json`)(file) as { getSharedEngine(): Promise<{ emitEvent(name: string, params: object): void }> };
    (await getSharedEngine()).emitEvent('projectNotice', {
      kind: 'commitRefused', op: 'commit', code: 'FILE_HELD', path: 'manifest.json', generation: 1, unsaved: true, unsavedCount: 1,
      why: 'another program is using manifest.json, so nothing was saved yet; the next save tries again',
    });
  }, '../audio-engine/engine-client.js');
  const notices = async (page: Page): Promise<string[]> => ((await tool(page, 'project_get_status', { nonce: Math.random() })).notices as { kind: string }[]).map(({ kind }) => kind);

  test('the page says that the song is not saved yet, until a save succeeds', async ({ page, electronApp }, info) => {
    const { ids } = await compose(page, (name) => info.outputPath(name), [PARTS[0]]);
    const { path } = await project(page) as unknown as { path: string };
    await tool(page, 'project_save', { nonce: Math.random() });

    const said = page.getByText(WORDS, { exact: true });
    const line = page.getByTitle(WORDS, { exact: true });
    const menu = page.getByTitle('Project options');
    await refuse(electronApp);
    await expect(said).toBeVisible();
    await expect(page.getByText('Not saved yet', { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath('held-save.png') });
    await refuse(electronApp);
    await page.waitForTimeout(500);
    await expect(said, 'said once, however often a save is stopped').toHaveCount(1);

    // The notice goes after a while. The Project menu says it for as long as it is so.
    await expect(said).toHaveCount(0, { timeout: 25_000 });
    await menu.click();
    await expect(line).toHaveText('Not saved yet');
    await page.screenshot({ path: info.outputPath('held-save-menu.png') });
    await menu.click();
    expect(await notices(page)).toContain('commitRefused');

    // The other program lets go while a new notice is up: the next save goes through, and the page does not say both.
    await refuse(electronApp);
    await expect(said).toBeVisible();
    await tool(page, 'dsl_track_volume', { trackId: ids[0], volume: 0.5 });
    await tool(page, 'project_save', { nonce: Math.random() });
    await expect(page.getByText('Saved now', { exact: true })).toBeVisible();
    await expect(said, 'the song is saved').toHaveCount(0, { timeout: 1_000 });
    await menu.click();
    await expect(page.getByText('Current Project', { exact: true })).toBeVisible();
    await expect(line).toHaveCount(0);
    expect(await notices(page)).not.toContain('commitRefused');
    expect((await project(page) as unknown as { path: string }).path, 'the same song, where it was').toBe(path);
  });
});
