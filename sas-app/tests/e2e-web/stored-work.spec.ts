import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { launchStudio } from './helpers/studio-harness';

const BASS = '@signalsandsorcery/bass-generator';
type Reply = { success: boolean; error?: string; projectId: string };
type Host = { electronAPI: {
  binding: Record<'newProject' | 'openProject' | 'saveProject', (arg?: unknown) => Promise<Reply>>;
  scene: { setLevel(id: string, db: number): Promise<Reply> };
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], scene?: string): Promise<unknown> };
} };

test.beforeEach(async ({ webContext }) => {
  await webContext.route('**/s/_/config.json', (route) => route.fulfill({ json: {} }));
});

const ready = (page: Page) => page.waitForFunction(() => !!(window as unknown as Host).electronAPI?.binding);

async function song(page: Page): Promise<string> {
  await launchStudio(page, { e2eTestMode: true, dismissModal: false });
  await ready(page);
  return page.evaluate(async (plugin) => {
    const { binding, pluginHost } = (window as unknown as Host).electronAPI;
    const { projectId } = await binding.newProject({ name: 'Song' });
    await pluginHost.invoke(plugin, 'createTrack', [{ name: 'Bass' }], 'scene-1');
    await binding.saveProject();
    return projectId;
  }, BASS);
}

for (const [what, prefix] of [['scenes', 'sas_browser_project_state::'], ['tracks', 'sas-web-plugin-state-v1']] as const) {
  test(`a project whose ${what} cannot be read is left as it is, says so and can be downloaded @web`, async ({ webContext }) => {
    const page = await webContext.newPage();
    const projectId = await song(page);
    const { key, damaged } = await page.evaluate(([start, id]) => {
      const at = Object.keys(localStorage).find((name) => name.includes(start) && (start.endsWith('::') ? name.endsWith(id) : !name.includes('::')))!;
      const text = localStorage.getItem(at)!;
      return { key: at, damaged: text.slice(0, Math.floor(text.length / 2)) };
    }, [prefix, projectId]);
    // Damaged from a page that is not Studio, so nothing of the old page writes after it.
    await page.route('**/blank-page', (route) => route.fulfill({ contentType: 'text/html', body: '<title>blank</title>' }));
    const studio = page.url();
    await page.goto(new URL('/blank-page', studio).href);
    await page.evaluate(([at, text]) => localStorage.setItem(at, text), [key, damaged]);
    await page.goto(studio);
    await ready(page);

    const notice = page.getByTestId('unreadable-project');
    await expect(notice).toContainText("This project can't be read");
    await page.evaluate(async (plugin) => {
      const { pluginHost } = (window as unknown as Host).electronAPI;
      await pluginHost.invoke(plugin, 'createTrack', [{ name: 'New' }], 'scene-1').catch(() => undefined);
    }, BASS);
    await expect(page.getByTestId('browser-toast-item').filter({ hasText: 'your change was not saved' })).toBeVisible();
    expect(await page.evaluate((at) => localStorage.getItem(at), key)).toBe(damaged);

    const [file] = await Promise.all([page.waitForEvent('download'), notice.getByRole('button', { name: 'Download its data' }).click()]);
    expect(await readFile((await file.path())!, 'utf8')).toBe(damaged);

    await page.evaluate(() => (window as unknown as Host).electronAPI.binding.newProject({ name: 'Other' }));
    await expect(notice).toHaveCount(0);
    expect(await page.evaluate((text) => Object.keys(localStorage).some((at) => localStorage.getItem(at) === text), damaged)).toBe(true);
  });
}

test('a saved project that is not open and whose tracks cannot be read opens with the notice @web', async ({ webContext }) => {
  const page = await webContext.newPage();
  const songId = await song(page);
  const { otherId, key, damaged } = await page.evaluate(async (id) => {
    const { binding } = (window as unknown as Host).electronAPI;
    const { projectId } = await binding.newProject({ name: 'Other' });
    const at = Object.keys(localStorage).find((name) => name.includes('sas-web-plugin-state-v1') && name.endsWith(`::${id}`))!;
    const text = localStorage.getItem(at)!;
    const half = text.slice(0, Math.floor(text.length / 2));
    localStorage.setItem(at, half);
    return { otherId: projectId, key: at, damaged: half };
  }, songId);

  const notice = page.getByTestId('unreadable-project');
  const open = (id: string) => page.evaluate((project) => (window as unknown as Host).electronAPI.binding.openProject(project), id);
  expect(await open(songId)).toMatchObject({ success: true, projectId: songId });
  await expect(notice).toContainText("This project can't be read");
  const [file] = await Promise.all([page.waitForEvent('download'), notice.getByRole('button', { name: 'Download its data' }).click()]);
  expect(await readFile((await file.path())!, 'utf8')).toBe(damaged);
  await page.reload();
  await expect(notice).toBeVisible();
  expect(await page.evaluate((at) => localStorage.getItem(at), key)).toBe(damaged);

  expect(await open(otherId)).toMatchObject({ success: true });
  await expect(notice).toHaveCount(0);
});

test('a full browser storage refuses the change in words, and a reload shows the last saved value @web', async ({ webContext }) => {
  const page = await webContext.newPage();
  await song(page);
  const reply = await page.evaluate(async (plugin) => {
    for (let size = 1 << 22; size >= 1; size >>= 1) {
      for (;;) try { localStorage.setItem('filler', (localStorage.getItem('filler') ?? '') + 'x'.repeat(size)); } catch { break; }
    }
    const { pluginHost } = (window as unknown as Host).electronAPI;
    return pluginHost.invoke(plugin, 'createTrack', [{ name: 'Too much' }], 'scene-1').then(() => 'saved', (error: Error) => error.message);
  }, BASS);
  expect(reply).toBe("Your browser's storage is full. Your last change was not saved.");
  await expect(page.getByTestId('browser-toast-item').filter({ hasText: 'storage is full' })).toBeVisible();
  await page.evaluate(() => localStorage.removeItem('filler'));
  await page.reload();
  await ready(page);
  const names = await page.evaluate(async (plugin) => (await (window as unknown as Host).electronAPI.pluginHost
    .invoke(plugin, 'getPluginTracks', [], 'scene-1') as { name: string }[]).map((track) => track.name), BASS);
  expect(names).toEqual(['Bass']);
});
