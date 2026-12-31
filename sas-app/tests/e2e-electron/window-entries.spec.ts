import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { openPanel, project } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { MAC } from './this-computer';
import { compose, heard, panel, PARTS, play, readWav, recordTheEngine, tool } from './tones';

/** Close Window, Minimize and Toggle Full Screen, chosen in the menu bar while the song plays and while it is recorded. */

const RECORDER = '@signalsandsorcery/recorder';
/** What macOS sends to the window when the entry is chosen. A test cannot press it there: `click()` of such an entry does nothing. */
const SENDS = { close: 'performClose:', minimize: 'performMiniaturize:', togglefullscreen: 'toggleFullScreen:' } as const;
const choose = (app: ElectronApplication, role: keyof typeof SENDS) => app.evaluate(({ app, BrowserWindow, Menu }, [role, action, mac]) => {
  const item = Menu.getApplicationMenu()!.items.flatMap(menu => menu.submenu?.items ?? []).find(item => item.role?.toLowerCase() === role || (!mac && role === 'close' && item.label === 'Close'));
  if (!item?.enabled || !item.visible) throw Error(`${role} cannot be chosen`);
  if (!mac) { const window = BrowserWindow.getAllWindows()[0]!; item.click({}, window, window.webContents); return; }
  app.focus({ steal: true });
  BrowserWindow.getAllWindows()[0]!.focus();
  Menu.sendActionToFirstResponder(action!);
}, [role, SENDS[role], MAC] as const);
const windowIs = (app: ElectronApplication, what: 'isVisible' | 'isMinimized' | 'isFullScreen', yes: boolean) =>
  expect.poll(() => app.evaluate(({ BrowserWindow }, what) => BrowserWindow.getAllWindows()[0]![what](), what), `${what} becomes ${yes}`).toBe(yes);
const back = (app: ElectronApplication) => app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.restore(); });
/** The window as a musician moves it: wide, back, down in the Dock, back. */
async function around(app: ElectronApplication, page: Page, meanwhile: (where: string) => Promise<unknown>): Promise<void> {
  await choose(app, 'togglefullscreen'); await windowIs(app, 'isFullScreen', true);
  await meanwhile('in full screen');
  await page.waitForTimeout(1_000); // macOS refuses to turn back while the window still moves
  await choose(app, 'togglefullscreen'); await windowIs(app, 'isFullScreen', false);
  await page.waitForTimeout(1_000);
  await choose(app, 'minimize'); await windowIs(app, 'isMinimized', true);
  await meanwhile('minimized');
  await back(app); await windowIs(app, 'isMinimized', false);
  await meanwhile('back again');
}

test.describe('The window entries of the menu bar while Studio works', () => {
  test.skip(!isolated || process.platform === 'linux', 'Dedicated isolated native runner on macOS or Windows required');
  test.setTimeout(150_000);
  test.beforeAll(() => { process.env.SAS_ENGINE_SIMULATED_INPUT = '0'; });
  test.afterAll(() => { delete process.env.SAS_ENGINE_SIMULATED_INPUT; });

  test('the song plays on in full screen and minimized, and ends with a closed window', async ({ page, electronApp }, info) => {
    await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await play(page);
    const usual = (await heard(page, 1)).level;
    expect(usual).toBeGreaterThan(-40);
    await around(electronApp, page, async where => {
      const { level, low } = await heard(page, 1.5);
      expect(Math.abs(level - usual), `heard ${where}`).toBeLessThan(0.5);
      expect(low, `without a gap ${where}`).toBeGreaterThan(usual - 3);
    });
    if (!MAC) { // the window is the app: closing it ends Studio, and the song with it
      await tool(page, 'project_save', {});
      const app = electronApp.process();
      await choose(electronApp, 'close').catch(() => undefined);
      await expect.poll(() => app.exitCode, { timeout: 30_000, message: 'Studio ends' }).toBe(0);
      return;
    }
    await choose(electronApp, 'close'); await windowIs(electronApp, 'isVisible', false);
    await page.waitForTimeout(300);
    expect((await heard(page, 1.5)).level, 'a closed window is silent').toBeLessThan(-60);
    await electronApp.evaluate(({ app }) => { app.emit('activate'); }); // a click in the Dock
    await windowIs(electronApp, 'isVisible', true);
    await play(page);
    expect(Math.abs((await heard(page, 1)).level - usual), 'one press of Play is enough').toBeLessThan(0.5);
  });

  test('a recording goes on through all of it; Close asks first, and either answer keeps the take whole', async ({ page, electronApp }, info) => {
    const { sceneId } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await recordTheEngine(page);
    await tool(page, 'scene_set_bars', { sceneId, barLength: 1 });
    await openPanel(page, 'recorder');
    const recorder = page.getByTestId('recorder-panel'), status = recorder.getByTestId('recorder-status');
    /** The next question of the native sheet gets this answer; the questions are kept. */
    const answer = (button: string) => electronApp.evaluate(({ dialog }, button) => {
      const g = globalThis as { asked?: string[] };
      g.asked ??= [];
      dialog.showMessageBox = (async (...args: unknown[]) => {
        const options = (args.length > 1 ? args[1] : args[0]) as { message: string; buttons: string[] };
        g.asked!.push(options.message);
        return { response: options.buttons.indexOf(button), checkboxChecked: false };
      }) as typeof dialog.showMessageBox;
    }, button);
    const asked = () => electronApp.evaluate(() => (globalThis as { asked?: string[] }).asked ?? []);

    await recorder.getByTestId('recorder-record-button').click();
    const began = Date.now();
    await expect(status).toContainText('Recording');
    await around(electronApp, page, async where => { await page.waitForTimeout(2_000); await expect(status, where).toContainText('Recording'); });

    await answer('Keep Open');
    await choose(electronApp, 'close');
    await expect.poll(asked).toEqual(['Recording is still in progress.']);
    await page.waitForTimeout(1_500);
    await windowIs(electronApp, 'isVisible', true);
    await expect(status, 'it records on').toContainText('Recording');

    await answer('Stop Recording');
    const seconds = (Date.now() - began) / 1000;
    await choose(electronApp, 'close');
    await expect.poll(asked).toHaveLength(2);
    await expect(status).toHaveText('Ready to record', { timeout: 20_000 });
    expect(await asked()).toHaveLength(2);
    await windowIs(electronApp, 'isVisible', true);
    const takes = await panel(page, RECORDER, sceneId, 'getPluginTracks') as { id: string }[];
    await expect(recorder.getByTestId('recorder-take-row')).toHaveCount(takes.length);

    // The saved song's own files: as long together as the recording was, and the tone in every tenth of a second.
    await tool(page, 'project_save', {});
    const { path } = await project(page) as unknown as { path: string };
    type Clip = { source: string; lengthFrames: number; provenance?: { chunkIndex?: number } };
    const clips: Clip[] = [];
    JSON.parse(readFileSync(join(path, 'project.json'), 'utf8'), (key, value) => { if (key === 'audioClips') clips.push(...value as Clip[]); return value as unknown; });
    const recorded = clips.filter(clip => clip.provenance?.chunkIndex !== undefined).sort((a, b) => a.provenance!.chunkIndex! - b.provenance!.chunkIndex!);
    expect(recorded.map(clip => clip.provenance!.chunkIndex), 'every pass, once').toEqual(takes.map((_, i) => i + 1));
    const parts = recorded.map(({ source }) => readWav(join(path, source)));
    const length = parts.reduce((sum, { rate, left }) => sum + left.length / rate, 0);
    console.log('MEASURED', JSON.stringify({ seconds, length, takes: takes.length}));
    expect(Math.abs(length - seconds), 'nothing is missing').toBeLessThan(1);
    const quiet: string[] = [];
    parts.forEach(({ rate, left }, at) => {
      const step = rate / 10;
      for (let i = at === 0 ? step * 5 : step; i + step <= left.length; i += step) {
        const loudest = left.subarray(i, i + step).reduce((most, v) => Math.max(most, Math.abs(v)), 0);
        if (loudest < 0.02) quiet.push(`pass ${at + 1} at ${(i / rate).toFixed(1)} s`);
      }
    });
    expect(quiet, 'no hole in any take').toEqual([]);
  });
});
