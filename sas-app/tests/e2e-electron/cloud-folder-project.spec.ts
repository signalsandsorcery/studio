import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { project } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { compose, master, PARTS, play, tool, type Studio } from './tones';

/** A project in a folder of a cloud service, opened with Open Project: one press, and a copy on this computer is open and plays. */

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
/**
 * Where the service keeps its files. Studio knows the place on each system before it closes the open project (OneDrive tells it in
 * the environment).
 */
const CLOUD = { darwin: join(homedir(), 'Library', 'CloudStorage', 'Dropbox'), win32: join(homedir(), 'OneDrive - Studio') }[process.platform as string] ?? join(homedir(), 'Dropbox');
if (isolated && process.platform === 'win32') process.env.OneDrive = CLOUD; // before Studio starts; the home is the test's own
const COPY = 'Copy to Local Projects and Open', MINE = 'Open the Copy on This Computer';

const bytes = (folder: string): Record<string, string> => Object.fromEntries((readdirSync(folder, { recursive: true }) as string[])
  .filter(name => statSync(join(folder, name)).isFile()).sort().map(name => [name, readFileSync(join(folder, name)).toString('base64')]));

/** What the system's two windows answer: the file window with `path`, the question with the button that is called `press`. */
const answer = (app: ElectronApplication, path: string, press: string): Promise<void> => app.evaluate(({ dialog }, [picked, label]) => {
  const kept = globalThis as { cloudAsked?: string[][] };
  kept.cloudAsked = [];
  dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [picked] })) as typeof dialog.showOpenDialog;
  dialog.showMessageBox = (async (...args: unknown[]) => {
    const { buttons = [] } = args[args.length - 1] as { buttons?: string[] };
    kept.cloudAsked!.push(buttons);
    return { response: buttons.indexOf(label), checkboxChecked: false };
  }) as typeof dialog.showMessageBox;
}, [path, press] as const);
const asked = (app: ElectronApplication): Promise<string[][]> => app.evaluate(() => (globalThis as { cloudAsked?: string[][] }).cloudAsked ?? []);
const bound = async (page: Page): Promise<string | undefined> => ((await project(page).catch(() => null)) as { path?: string } | null)?.path;

test.describe('A project in a cloud folder, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  test('is copied here and opened with one press; the next time the copy with the work in it comes first', async ({ page, electronApp }, info) => {
    const { ids } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await tool(page, 'project_save', {});
    const home = (await bound(page))!;
    const shelf = join(CLOUD, `Shelf ${Date.now()}`);
    const cloud = join(shelf, `Cloud Song ${Date.now()}.sasproject`);
    mkdirSync(shelf, { recursive: true });
    // Another project than the open one: a copy of its folder would carry its id.
    const other = info.outputPath('Other.sasproject');
    await electronApp.evaluate(({ dialog }, to) => { dialog.showSaveDialog = (async () => ({ canceled: false, filePath: to })) as typeof dialog.showSaveDialog; }, other);
    await page.keyboard.press(`${MOD}+Shift+s`);
    await expect.poll(() => bound(page), 'Save As goes on in the copy').toBe(other);
    await answer(electronApp, home, '');
    await page.keyboard.press(`${MOD}+o`);
    await expect.poll(() => bound(page)).toBe(home);
    cpSync(other, cloud, { recursive: true, filter: name => !name.endsWith('.lock') });
    const before = bytes(cloud);

    // Cancel: the open project stays open, and no error is shown. It was not closed for the question: it still plays.
    await answer(electronApp, cloud, 'Cancel');
    await play(page);
    await expect.poll(() => master(page), 'the open project plays').toBeGreaterThan(-60);
    await page.keyboard.press(`${MOD}+o`);
    await expect.poll(async () => (await asked(electronApp)).length).toBe(1);
    await page.waitForTimeout(1_000);
    await expect.poll(() => master(page), 'and goes on').toBeGreaterThan(-60);
    await play(page);
    await expect(page.getByTestId('project-loading-overlay')).toHaveCount(0);
    expect(await bound(page)).toBe(home);
    await expect(page.getByText(/cloud-synced folder/)).toHaveCount(0);

    // A file in the project is picked, as after a step into its folder.
    const question = (await asked(electronApp))[0];
    const again = question.includes(MINE); // `Other` has the same id and is on this computer
    expect(again, 'the copy on this computer is known').toBe(true);
    await answer(electronApp, join(cloud, 'project.json'), 'Copy Again and Open');
    await page.keyboard.press(`${MOD}+o`);
    await expect.poll(() => bound(page), { timeout: 30_000 }).toMatch(/New engine[\\/]Cloud Song \d+\.sasproject$/);
    const mine = (await bound(page))!;
    await expect(page.getByTestId('project-loading-overlay')).toHaveCount(0);
    await play(page);
    await expect.poll(() => master(page), 'the copy plays').toBeGreaterThan(-60);
    await play(page);
    await tool(page, 'dsl_track_rename', { trackId: ids[0], name: 'Changed in the copy' }).catch(() => undefined);
    await tool(page, 'project_save', { nonce: Math.random() });
    expect(bytes(cloud), 'the project in the cloud folder is as it was').toEqual(before);

    // The next day: the same project is picked again.
    await answer(electronApp, home, '');
    await page.keyboard.press(`${MOD}+o`);
    await expect.poll(() => bound(page)).toBe(home);
    await answer(electronApp, cloud, MINE);
    await page.keyboard.press(`${MOD}+o`);
    await expect.poll(() => bound(page), 'the copy last used opens').toBe(mine);
    expect(readdirSync(join(mine, '..')).filter(name => name.startsWith('.project-copy-')), 'no scratch is left').toEqual([]);

    // The tool, without a window: refused with the way on, then copied.
    const open = (params: object): Promise<string> => page.evaluate(async p => JSON.stringify(await (window as unknown as Studio).electronAPI.tools.execute('project_open', p)), { ...params, nonce: Math.random() });
    const refused = await open({ path: cloud });
    expect(refused).toContain('project_cloud_synced');
    expect(refused).toContain(JSON.stringify(mine).slice(1, -1)); // as JSON writes a path
    expect(await open({ path: cloud, copyToLocal: true })).toContain('"outcome":"copied"');
    expect(await bound(page)).not.toBe(mine);
    expect(existsSync(cloud)).toBe(true);
  });

  test('without a copy on this computer one press is all', async ({ page, electronApp }, info) => {
    await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await tool(page, 'project_save', {});
    const home = (await bound(page))!;
    const shelf = join(CLOUD, `Shelf ${Date.now()}`);
    const cloud = join(shelf, `Only There ${Date.now()}.sasproject`);
    mkdirSync(shelf, { recursive: true });
    // An id of its own, as a project from another computer has: saved under another name, and then moved away from here.
    const other = info.outputPath('Other.sasproject');
    await electronApp.evaluate(({ dialog }, to) => { dialog.showSaveDialog = (async () => ({ canceled: false, filePath: to })) as typeof dialog.showSaveDialog; }, other);
    await page.keyboard.press(`${MOD}+Shift+s`);
    await expect.poll(() => bound(page), 'Save As goes on in the copy').toBe(other);
    await answer(electronApp, home, '');
    await page.keyboard.press(`${MOD}+o`);
    await expect.poll(() => bound(page)).toBe(home);
    renameSync(other, cloud);
    await answer(electronApp, cloud, COPY);
    await page.keyboard.press(`${MOD}+o`);
    await expect.poll(() => bound(page), { timeout: 30_000 }).toMatch(/New engine[\\/]Only There \d+\.sasproject$/);
    expect(await asked(electronApp)).toEqual([[COPY, 'Cancel']]);
    await play(page);
    await expect.poll(() => master(page), 'the copy plays').toBeGreaterThan(-60);
    await play(page);
  });
});
