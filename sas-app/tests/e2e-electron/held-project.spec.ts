import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { project } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { setReadable } from './this-computer';
import { compose, PARTS } from './tones';

/** A project that cannot be read now: the page says why and what to do, the open song stays open, and later the same project opens. */
test.describe('A project that cannot be read for a moment, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(120_000);

  const now = async (page: Page) => (await project(page) as unknown as { path: string }).path;
  const menu = async (page: Page, item: string): Promise<void> => {
    await page.getByTitle('Project options').click();
    await page.getByRole('button', { name: item, exact: true }).click();
  };
  const open = async (page: Page, app: ElectronApplication, path: string): Promise<void> => {
    await app.evaluate(({ dialog }, picked) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [picked] })) as typeof dialog.showOpenDialog;
    }, path);
    await menu(page, 'Open...');
  };
  /** Two songs: the first is on the disk, the second is open. */
  const twoSongs = async (page: Page, fileFor: (name: string) => string): Promise<[string, string]> => {
    await compose(page, fileFor, [PARTS[0]]);
    const first = await now(page);
    await menu(page, 'New Project...');
    await page.getByRole('textbox', { name: 'Project Name' }).fill(`Second ${Date.now()}`);
    await page.getByRole('button', { name: 'Create Project' }).click();
    await expect.poll(() => now(page).catch(() => first)).not.toBe(first);
    return [first, await now(page)];
  };
  /** The sentence stands on the page from its first word to its last, inside the window. */
  const whole = async (page: Page, words: string): Promise<void> => {
    const said = page.getByText(words, { exact: true });
    await expect(said).toBeVisible();
    const cut = await said.evaluate((one) => {
      const text = document.createRange();
      text.selectNodeContents(one);
      const { left, right, top, bottom } = text.getBoundingClientRect();
      let outside = left < 0 || top < 0 || right > innerWidth || bottom > innerHeight;
      for (let box: Element | null = one; box; box = box.parentElement) {
        if (getComputedStyle(box).overflow === 'visible') continue;
        const edge = box.getBoundingClientRect();
        outside ||= left < edge.left - 1 || right > edge.right + 1 || top < edge.top - 1 || bottom > edge.bottom + 1;
      }
      return { outside, clamped: getComputedStyle(one).webkitLineClamp };
    });
    expect(cut).toEqual({ outside: false, clamped: 'none' });
  };

  test('another program holds it: the page says to close that program, and once it is closed the project opens', async ({ page, electronApp }, info) => {
    const [first, second] = await twoSongs(page, (name) => info.outputPath(name));
    // Only Windows lets a program hold a file against all others, so the answer of the system is given here.
    await electronApp.evaluate((_, file) => {
      const fs = process.getBuiltinModule('fs');
      const read = fs.readFileSync;
      (globalThis as { letGo?: () => void }).letGo = () => { fs.readFileSync = read; };
      fs.readFileSync = ((path: string, ...rest: []) => {
        if (path === file) throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${file}'`), { code: 'EBUSY' });
        return read(path, ...rest);
      }) as typeof fs.readFileSync;
    }, join(first, 'manifest.json'));
    await open(page, electronApp, first);
    await whole(page, "Another program is using the project's file manifest.json. Nothing was changed. Close the other program, a sync or backup program for example, or restart the computer. Then try again.");
    await page.screenshot({ path: info.outputPath('held.png') });
    expect(await now(page), 'the open song stays open').toBe(second);

    await electronApp.evaluate(() => (globalThis as { letGo?: () => void }).letGo!());
    await open(page, electronApp, first);
    await expect.poll(() => now(page).catch(() => '')).toBe(first);
  });

  test('this account may not read it: the page says to give oneself the right, and then the project opens', async ({ page, electronApp }, info) => {
    const [first, second] = await twoSongs(page, (name) => info.outputPath(name));
    const file = join(first, 'manifest.json');
    const before = readFileSync(file, 'utf8');
    setReadable(file, false);
    try {
      await open(page, electronApp, first);
      await whole(page, "The project's file manifest.json could not be read: this account is not allowed to read it. Nothing was changed. Give yourself the right to read it, then try again.");
      expect(await now(page), 'the open song stays open').toBe(second);
    } finally {
      setReadable(file, true);
    }
    expect(readFileSync(file, 'utf8'), 'it is as it was').toBe(before);
    await open(page, electronApp, first);
    await expect.poll(() => now(page).catch(() => '')).toBe(first);
  });
});
