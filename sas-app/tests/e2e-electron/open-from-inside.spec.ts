import { cpSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { project } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { compose, master, PARTS, play, tool } from './tones';

/** Open Project, where the pick is not the project itself: something in it, or the folder around it. */

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

const picks = (app: ElectronApplication, path: string): Promise<void> => app.evaluate(({ dialog }, picked) => {
  dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [picked] })) as typeof dialog.showOpenDialog;
}, path);
const bound = async (page: Page): Promise<string | undefined> => ((await project(page).catch(() => null)) as { path?: string } | null)?.path;

test.describe('Open Project from inside or around a project, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  test('a file or folder in it opens it, and so does the folder that holds only it; of two nothing is guessed', async ({ page, electronApp }, info) => {
    await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await tool(page, 'project_save', {});
    const home = (await bound(page))!;
    const shelf = info.outputPath('One Song Here'), song = join(shelf, 'Inside.sasproject');
    const both = info.outputPath('Two Songs Here');
    mkdirSync(shelf);
    for (const name of ['First', 'Second']) cpSync(home, join(both, `${name}.sasproject`), { recursive: true, filter: from => !from.endsWith('.lock') });
    await electronApp.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as typeof dialog.showSaveDialog; }, song);
    await page.keyboard.press(`${MOD}+Shift+s`);
    await expect.poll(() => bound(page), 'Save As goes on in the copy').toBe(song);

    const open = async (picked: string, opens: string): Promise<void> => {
      await picks(electronApp, picked);
      await page.keyboard.press(`${MOD}+o`);
      await expect.poll(() => bound(page), { message: picked, timeout: 30_000 }).toBe(opens);
      await expect(page.getByTestId('project-loading-overlay')).toHaveCount(0);
    };
    for (const picked of [join(song, 'project.json'), join(song, 'audio'), dirname(song)]) {
      await open(home, home);
      await open(picked, song);
    }
    await play(page);
    await expect.poll(() => master(page), 'the project that was opened so plays').toBeGreaterThan(-60);
    await play(page);

    // Two projects in the folder: that is said, and the open one stays.
    await picks(electronApp, both);
    await page.keyboard.press(`${MOD}+o`);
    await expect(page.getByRole('alert').filter({ hasText: 'Choose a folder whose name ends in .sasproject' })).toBeVisible({ timeout: 15_000 });
    expect(await bound(page)).toBe(song);
  });
});
