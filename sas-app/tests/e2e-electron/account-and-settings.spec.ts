import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import packageJson from '../../package.json';
import { apiReady } from '../flows/studio-page';
import { accountService } from './account-service';
import { expect, restartApp, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { appFolder } from './this-computer';

/** The buttons around the song: the window's own, the account's, and those of Settings. The browser and the file manager are lists here. */

type Outside = { opened: string[]; folders: string[] };
const outside = (app: ElectronApplication): Promise<Outside> => app.evaluate(() => (globalThis as unknown as { outside: Outside }).outside);
const listOutside = (app: ElectronApplication): Promise<void> => app.evaluate(({ shell }) => {
  const kept: Outside = (globalThis as unknown as { outside: Outside }).outside = { opened: [], folders: [] };
  shell.openExternal = async (address: string) => { kept.opened.push(address); };
  shell.openPath = async (folder: string) => { kept.folders.push(folder); return ''; };
  shell.showItemInFolder = (file: string) => { kept.folders.push(file); };
});
const lastOpened = async (app: ElectronApplication): Promise<string | undefined> => (await outside(app)).opened.at(-1);
const lastFolder = async (app: ElectronApplication): Promise<string | undefined> => (await outside(app)).folders.at(-1);

/** Settings, with one of its sections open. */
async function section(page: Page, title: string): Promise<void> {
  if (await page.getByTestId('project-binding-modal').isVisible()) {
    expect((await page.evaluate(() => (window as unknown as { electronAPI: { binding: { newProject(): Promise<{ success: boolean }> } } }).electronAPI.binding.newProject())).success).toBe(true);
    await expect(page.getByTestId('project-binding-modal')).toBeHidden();
  }
  const header = page.getByRole('button', { name: `✦ ${title}`, exact: true }).or(page.getByRole('button', { name: title, exact: true }));
  if (!await header.first().isVisible()) await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(header.first()).toBeVisible();
  if (await header.first().getAttribute('aria-expanded') !== 'true') await header.first().click();
  await expect(header.first()).toHaveAttribute('aria-expanded', 'true');
}

test.describe('The buttons around the song, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  test('the window grows, comes back to its size and is minimized by its own buttons, also while a project is chosen', async ({ page, electronApp }) => {
    await expect(page.getByTestId('project-binding-modal'), 'no project is open yet').toBeVisible();
    const is = (what: 'isMaximized' | 'isMinimized'): Promise<boolean> => electronApp.evaluate(({ BrowserWindow }, name) => BrowserWindow.getAllWindows()[0]![name](), what);
    const size = (): Promise<number[]> => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getSize());
    const before = await size(), was = await is('isMaximized');
    await page.getByRole('button', { name: 'Maximize window' }).click();
    await expect.poll(() => is('isMaximized')).toBe(!was);
    expect(await size()).not.toEqual(before);
    await page.getByRole('button', { name: 'Maximize window' }).click();
    await expect.poll(() => is('isMaximized')).toBe(was);
    await expect.poll(size).toEqual(before);
    await page.getByRole('button', { name: 'Minimize window' }).click();
    await expect.poll(() => is('isMinimized')).toBe(true);
    await electronApp.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.restore(); });
    await expect.poll(() => is('isMinimized')).toBe(false);
  });

  test('one signs in through the browser, sees the account and its plan, is led to the billing page, and signs out', async ({ page, electronApp }) => {
    await listOutside(electronApp);
    const service = await accountService(electronApp);
    try {
      await electronApp.evaluate(() => { delete process.env.CLERK_AUTH_TOKEN; });
      await page.getByRole('button', { name: 'Sign up / Sign in', exact: true }).click();
      await expect.poll(async () => await lastOpened(electronApp) ?? '').toContain('/auth/electron?');
      const asked = new URL((await lastOpened(electronApp))!).searchParams;
      // The browser comes back, as it does after a sign-in on the page.
      const back = new URL(asked.get('redirect_url')!);
      back.searchParams.set('state', asked.get('state')!);
      back.searchParams.set('code', 'signed-in');
      expect((await fetch(back)).status).toBe(200);

      const menu = page.getByRole('button', { name: 'Account menu' });
      await menu.click();
      await expect(menu).toHaveAttribute('aria-expanded', 'true');
      await expect(page.getByText('ann of the band', { exact: true }).first()).toBeVisible();
      await expect(page.getByText('FREE', { exact: true }).first()).toBeVisible();
      await page.getByText('Signals & Sorcery Lab', { exact: true }).first().click();
      await expect(menu, 'a press beside the menu closes it').toHaveAttribute('aria-expanded', 'false');
      await menu.click();
      await page.getByRole('button', { name: '✦ Upgrade to Paid' }).click();
      await expect.poll(() => lastOpened(electronApp)).toBe('https://accounts.signalsandsorceryapi.com/user');

      await page.reload();
      await apiReady(page);
      await expect(menu, 'still signed in').toBeVisible({ timeout: 15_000 });
      await menu.click();
      await page.getByRole('button', { name: 'Logout', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Sign up / Sign in', exact: true })).toBeVisible();
      await page.reload();
      await apiReady(page);
      await expect(page.getByRole('button', { name: 'Sign up / Sign in', exact: true }), 'signed out for good').toBeVisible();
      expect(service.refused).toEqual([]);
    } finally {
      await service.close();
    }
  });

  test('About names the version, the terms and the licences, and each link leads to its own page', async ({ page, electronApp }) => {
    await listOutside(electronApp);
    await section(page, 'About');
    await expect(page.getByText(`v${packageJson.version}`, { exact: true })).toBeVisible();
    for (const [name, address] of [['Privacy Policy', 'https://signalsandsorcery.com/privacy-policy/'], ['Terms of Service', 'https://signalsandsorcery.com/terms-of-service/'], ['Full Web Notices ↗', 'https://signalsandsorcery.com/open-source-notices/']] as const) {
      await page.getByRole('button', { name, exact: true }).click();
      await expect.poll(() => lastOpened(electronApp), name).toBe(address);
    }
    const toggle = page.getByTestId('open-source-notices-toggle'), list = page.getByTestId('open-source-notices-list');
    await toggle.click();
    const notices = list.locator('[data-testid^="oss-notice-"]');
    expect(await notices.count()).toBeGreaterThan(3);
    const led = new Set<string>();
    for (const notice of await notices.all()) for (const name of ['Corresponding Source ↗', 'License Text ↗']) {
      const before = (await outside(electronApp)).opened.length;
      await notice.getByRole('button', { name }).click();
      await expect.poll(async () => (await outside(electronApp)).opened.length).toBe(before + 1);
      const address = (await lastOpened(electronApp))!;
      expect(address).toMatch(/^https:\/\/[^ ]+$/);
      if (name.startsWith('Corr')) led.add(address);
    }
    expect(led.size, 'every part has a source of its own').toBe(await notices.count());
    await toggle.click();
    await expect(list).toBeHidden();
  });

  test('every place where Studio keeps files is shown in its folder, and clearing exports for Ableton, which do not exist yet, says so', async ({ page, electronApp }) => {
    await listOutside(electronApp);
    await section(page, 'File Locations');
    const places = page.getByTestId('file-locations-section'), open = places.getByRole('button', { name: 'Open', exact: true });
    await expect(open.first()).toBeVisible();
    const shown = await places.locator('p.font-mono').allTextContents();
    expect(await open.count()).toBe(shown.length);
    for (const [i, path] of shown.entries()) {
      const before = (await outside(electronApp)).folders.length;
      await open.nth(i).click();
      await expect.poll(async () => (await outside(electronApp)).folders.length, path).toBe(before + 1);
      const folder = (await lastFolder(electronApp))!;
      expect(existsSync(folder), folder).toBe(true);
      expect(resolve(path).startsWith(resolve(folder)), `${folder} holds ${path}`).toBe(true);
    }

    const paths = await page.evaluate(() => (window as unknown as { electronAPI: { appPaths: { getPaths(): Promise<{ group: string; entries: { label: string; path: string }[] }[]> } } }).electronAPI.appPaths.getPaths());
    const exports = paths.find(({ group }) => group === 'Ableton')!.entries[0]!.path;
    const bundle = join(exports, 'A test scene'), clear = page.getByTestId('clear-ableton-exports-btn'), refusal = page.getByText(/There are no Ableton exports to clear/);
    mkdirSync(bundle, { recursive: true });
    page.once('dialog', dialog => { void dialog.dismiss(); });
    await clear.click();
    await expect(clear).toBeEnabled();
    await expect(refusal, 'nothing is asked for without a yes').toBeHidden();
    page.once('dialog', dialog => { void dialog.accept(); });
    await clear.click();
    await expect(refusal.first()).toBeVisible();
    expect(existsSync(bundle), 'and nothing was touched').toBe(true);
  });

  test('the log is switched off and on by hand, shown in its folder, and cleared once that was confirmed', async ({ page, electronApp }) => {
    await listOutside(electronApp);
    const log = await page.evaluate(() => (window as unknown as { electronAPI: { logging: { getPath(): Promise<string> } } }).electronAPI.logging.getPath());
    await section(page, 'General Settings');
    const on = page.getByRole('checkbox', { name: /Enable Application Logs/ });
    await expect(on).toBeChecked();
    await expect(page.getByText(log, { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Open Folder', exact: true }).first().click();
    await expect.poll(async () => existsSync(join(await lastFolder(electronApp) ?? '', 'main.log'))).toBe(true);

    const say = (words: string): Promise<void> => electronApp.evaluate((_, text) => { console.log(text); }, words);
    const first = readFileSync(log, 'utf8').split('\n', 1)[0]!;
    await page.getByTestId('settings-clear-log').click();
    await page.getByTestId('clear-log-cancel').click();
    expect(readFileSync(log, 'utf8')).toContain(first);
    await page.getByTestId('settings-clear-log').click();
    await page.getByTestId('clear-log-confirm').click();
    await expect.poll(() => readFileSync(log, 'utf8').includes(first)).toBe(false);

    await on.uncheck();
    await expect(page.getByTestId('settings-clear-log')).toBeHidden();
    await say('said while it is off');
    await page.waitForTimeout(500);
    const quiet = existsSync(log) ? statSync(log).size : 0;
    await say('said while it is off, too');
    await page.waitForTimeout(500);
    expect(existsSync(log) ? statSync(log).size : 0, 'nothing is written').toBe(quiet);
    await on.check();
    await expect(page.getByTestId('settings-clear-log')).toBeVisible();
    await say('said while it is on');
    await expect.poll(() => readFileSync(log, 'utf8')).toContain('said while it is on');
    expect(readFileSync(log, 'utf8')).not.toContain('said while it is off');
  });

  test('panels change places and go by hand after a restart; one from a folder is found, and is removed once that was confirmed', async ({ page: first, electronApp }) => {
    type Api = { electronAPI: { pluginManager: { list(): Promise<{ id: string; builtIn: boolean; enabled: boolean }[]> } } };
    const listed = async (page: Page): Promise<string[]> => (await page.evaluate(() => (window as unknown as Api).electronAPI.pluginManager.list())).map(({ id }) => id).filter(id => id.startsWith('@signalsandsorcery/'));
    const rows = async (page: Page): Promise<string[]> => (await page.locator('[data-testid^="plugin-item-"]').evaluateAll(all => all.map(one => one.getAttribute('data-testid')!.replace('plugin-item-', '')))).filter(id => id.startsWith('@signalsandsorcery/'));
    const shown = (page: Page): Promise<string[]> => page.locator('[data-testid^="accordion-section-@"], [data-testid^="accordion-section-drums"], [data-testid^="accordion-section-instruments"]').evaluateAll(all => all.map(one => one.getAttribute('data-testid')!));
    let app = electronApp, page = first;
    await listOutside(app);
    const panelsBefore = await shown(page);
    await section(page, 'Manage Plugins');
    await expect(page.locator('[data-testid^="plugin-item-"]').first()).toBeVisible();
    const before = await rows(page);
    expect(before).toEqual(await listed(page));
    await expect(page.getByTestId(`plugin-move-up-${before[0]}`)).toBeDisabled();
    await expect(page.locator('[data-testid^="plugin-move-down-"]').last()).toBeDisabled();
    try {
      // The first move says that a restart is needed; Later leaves that in a line, and the next move does not ask again.
      await page.getByTestId(`plugin-move-down-${before[0]}`).click();
      await expect(page.getByTestId('plugin-restart-modal')).toBeVisible();
      await page.getByTestId('plugin-restart-modal-restart-button').click();
      await expect(page.getByTestId('plugin-restart-modal-error'), 'an app that is not packaged cannot start itself again').toBeVisible();
      await page.getByTestId('plugin-restart-modal-later-button').click();
      await expect(page.getByTestId('plugin-restart-modal')).toBeHidden();
      await page.getByTestId('plugin-restart-banner-button').click();
      await expect(page.getByTestId('plugin-restart-banner-error')).toBeVisible();
      const moved = [before[1]!, before[0]!, ...before.slice(2)];
      await expect.poll(() => rows(page)).toEqual(moved);
      const toggle = (on: Page) => on.getByTestId(`plugin-toggle-${before[2]}`);
      await toggle(page).uncheck({ force: true });
      await expect(toggle(page)).not.toBeChecked();
      await expect(page.getByTestId('plugin-restart-modal')).toBeHidden();

      // Only an address on GitHub is taken.
      await page.getByTestId('plugin-add-button').click();
      await expect(page.getByTestId('plugin-install-button')).toBeDisabled();
      await page.getByTestId('plugin-install-url-input').fill('https://example.invalid/panel');
      await page.getByTestId('plugin-install-button').click();
      await expect(page.getByTestId('plugin-install-result')).toContainText('Only GitHub');
      await page.getByTestId('plugin-install-cancel-button').click();
      await expect(page.getByTestId('plugin-install-form')).toBeHidden();
      await page.getByTestId('plugin-open-folder-button').click();
      await expect.poll(() => lastFolder(app)).toBe(join(appFolder(), 'plugins'));

      const folder = join(appFolder(), 'plugins', 'by-hand');
      mkdirSync(join(folder, 'dist'), { recursive: true });
      writeFileSync(join(folder, 'plugin.json'), JSON.stringify({ id: 'by-hand', displayName: 'By Hand', version: '1.0.0', description: 'x', generatorType: 'midi', main: 'dist/index.js', minHostVersion: '2.0.0' }));
      writeFileSync(join(folder, 'dist/index.js'), 'exports.default = class { constructor() { this.id = "by-hand"; this.displayName = "By Hand"; this.version = "1.0.0"; this.description = "x"; this.generatorType = "midi"; } async activate() {} async deactivate() {} getUIComponent() { return () => null; } getSettingsSchema() { return null; } };');
      await page.getByTestId('plugin-refresh-button').click();
      await expect(page.getByTestId('plugin-item-by-hand')).toBeVisible();
      page.once('dialog', dialog => { void dialog.dismiss(); });
      await page.getByTestId('plugin-remove-by-hand').click();
      expect(existsSync(folder)).toBe(true);
      page.once('dialog', dialog => { void dialog.accept(); });
      await page.getByTestId('plugin-remove-by-hand').click();
      await expect(page.getByTestId('plugin-item-by-hand')).toBeHidden();
      expect(existsSync(folder)).toBe(false);

      ({ newApp: app, newPage: page } = await restartApp(app));
      await apiReady(page);
      expect(await listed(page), 'the order is kept').toEqual(moved);
      expect((await shown(page)).length, 'one panel fewer').toBe(panelsBefore.length - 1);
      await section(page, 'Manage Plugins');
      await toggle(page).check({ force: true });
      await page.getByTestId('plugin-restart-modal-later-button').click();
      await page.getByTestId(`plugin-move-up-${before[0]}`).click();
      await expect.poll(() => rows(page)).toEqual(before);
    } finally {
      if (app !== electronApp) await app.close();
    }
  });
});
