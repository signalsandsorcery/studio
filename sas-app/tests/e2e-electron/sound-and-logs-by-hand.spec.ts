import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { diagLogRoot } from '../../src/main/services/diagnostics/diag-common';
import { expect, restartApp, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { appFolder, unzip, zipNames } from './this-computer';
import { compose } from './tones';

/** Settings, pressed by hand: the log of the engine and its report, and where the sound goes. */

async function section(page: Page, title: string): Promise<void> {
  const header = page.getByText(title, { exact: true });
  if (!await header.isVisible()) await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await header.click();
}

/**
 * Two outputs that are not there: a test opens no real one. They answer in place of the engine's two calls for them,
 * and everything from the page to those calls is Studio's own.
 */
const twoOutputs = (app: ElectronApplication): Promise<void> => app.evaluate(({ ipcMain, shell }) => {
  type Handler = (event: unknown, method: string, params?: { id?: string }, ...rest: unknown[]) => unknown;
  const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers, run = handlers.get('tools:execute')!;
  const state = { used: [] as string[], saved: null as string | null, current: 'desk' as string | null, opened: [] as string[], away: false };
  Object.assign(globalThis, { outputs: state });
  shell.openExternal = async (address: string) => { state.opened.push(address); };
  const answer = (changes: unknown): unknown => ({ success: true, result: { success: true, action: 'outputs', message: '', changes } });
  handlers.set('tools:execute', (event, method, params, ...rest) => {
    if (method === 'audio_list_output_devices') {
      return answer({
        devices: [{ id: 'desk', name: 'Desk speakers', isDefault: true, channels: 2, transport: 'builtIn' }, ...(state.away ? [] : [{ id: 'phones', name: 'Head phones', isDefault: false, channels: 2, transport: 'usb' }])],
        current: state.current, saved: state.saved, savedMissing: state.saved === 'phones' && state.away, savedName: 'Head phones',
      });
    }
    if (method === 'audio_use_output_device') {
      const id = params!.id!;
      state.used.push(id);
      if (id === 'phones' && state.away) return { success: true, result: { success: false, action: method, message: '', error: 'That output is not connected.' } };
      state.saved = id === 'default' ? null : id;
      state.current = id === 'default' ? 'desk' : id;
      return answer({ id });
    }
    return run(event, method, params, ...rest);
  });
});
type Outputs = { used: string[]; saved: string | null; current: string | null; opened: string[]; away: boolean };
const outputs = (app: ElectronApplication): Promise<Outputs> => app.evaluate(() => (globalThis as unknown as { outputs: Outputs }).outputs);

test.describe('Sound and logs in Settings, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  test('how much is logged is chosen by hand and kept; the report holds the logs, and the names only with the tick', async ({ page: first, electronApp }, info) => {
    await compose(first, name => name, []);
    await section(first, 'Diagnostics');
    const help = first.getByTestId('settings-diagnostics-help');
    await first.getByTestId('settings-diagnostics-off').click();
    await expect(help).toContainText('Warnings and errors only.');
    await first.getByTestId('settings-diagnostics-verbose').click();
    await expect(help).toContainText(/Every call, for one hour, then back to Normal\. Until \d/);
    await first.getByTestId('settings-diagnostics-normal').click();
    await expect(help).not.toContainText('Until');
    await first.getByTestId('settings-diagnostics-off').click();
    await expect(first.getByTestId('settings-diagnostics-off')).toBeChecked();

    // An engine built for tests may keep its own logs elsewhere: this one is where a shipped engine writes.
    const logs = join(diagLogRoot(await electronApp.evaluate(() => process.env.HOME!), process.platform, appFolder()), 'core');
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, 'core-20260101T000000Z-4242.log'), `${JSON.stringify({ level: 'warn', area: 'rpc', comp: 'core', msg: 'a line to be found again' })}\n`);

    const { newApp: app, newPage: page } = await restartApp(electronApp);
    await compose(page, name => name, []);
    await section(page, 'Diagnostics');
    await expect(page.getByTestId('settings-diagnostics-off'), 'the choice is kept').toBeChecked();
    for (const names of [false, true]) {
      const path = info.outputPath(`report-${names}.zip`), out = info.outputPath(`report-${names}`);
      await app.evaluate(({ dialog, shell }, filePath) => {
        dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as typeof dialog.showSaveDialog;
        shell.showItemInFolder = () => undefined;
      }, path);
      if (names) await page.getByTestId('settings-diagnostics-include-names').check();
      await page.getByTestId('settings-diagnostics-save').click();
      await expect(page.getByTestId('settings-diagnostics-note')).toContainText(path);
      const inside = zipNames(path);
      expect(inside.some(name => /core-20260101T000000Z-4242\.log(\.gz)?$/.test(name)), 'the log, which Studio packs when it is old').toBe(true);
      expect(inside.includes('names.json'), 'what the scrambled words were').toBe(names);
      unzip(path, out);
      await expect(page.getByTestId('settings-diagnostics-include-names'), 'the tick is for one report').not.toBeChecked();
    }
    // A save that was called off says nothing.
    await app.evaluate(({ dialog }) => { dialog.showSaveDialog = (async () => ({ canceled: true, filePath: '' })) as typeof dialog.showSaveDialog; });
    const said = await page.getByTestId('settings-diagnostics-note').textContent();
    await page.getByTestId('settings-diagnostics-save').click();
    await expect(page.getByTestId('settings-diagnostics-save')).toBeEnabled();
    await expect(page.getByTestId('settings-diagnostics-note')).toHaveText(said!);
    await app.close();
  });

  test('the output is chosen by name, follows the system again, is used again after it was lost, and a refusal is said', async ({ page, electronApp }) => {
    await twoOutputs(electronApp);
    await compose(page, name => name, []);
    await section(page, 'Audio In / Out');
    const choice = page.getByTestId('audio-routing-output-device-select'), follow = page.getByTestId('audio-routing-follow-default-checkbox');
    await expect(choice.locator('option')).toHaveText(['System default', 'Desk speakers (system default)', 'Head phones']);
    await expect(choice).toHaveValue('default');
    await expect(follow).toBeChecked();

    await choice.selectOption('phones');
    await expect(choice).toHaveValue('phones');
    await expect(follow, 'a chosen output is not changed by the system').not.toBeChecked();
    await choice.selectOption('default');
    await expect(choice).toHaveValue('default');
    await expect(follow).toBeChecked();
    expect((await outputs(electronApp)).used).toEqual(['phones', 'default']);

    // Lost while it plays: nothing is heard until one presses.
    await choice.selectOption('phones');
    await expect(choice).toHaveValue('phones');
    await electronApp.evaluate(() => { const { outputs: o } = globalThis as unknown as { outputs: Outputs }; o.current = null; o.away = true; });
    await page.keyboard.press('Escape');
    await section(page, 'Audio In / Out');
    await expect(page.getByTestId('audio-routing-output-device-silent')).toContainText('Nothing is heard');
    await expect(choice.locator('option:checked')).toHaveText('Head phones (not connected)');
    await page.getByTestId('audio-routing-output-device-again').click();
    await expect(page.getByTestId('audio-routing-output-device-error')).toContainText('not connected');
    await electronApp.evaluate(() => { (globalThis as unknown as { outputs: Outputs }).outputs.away = false; });
    await page.getByTestId('audio-routing-output-device-again').click();
    await expect(page.getByTestId('audio-routing-output-device-silent')).toHaveCount(0);
    await expect(page.getByTestId('audio-routing-output-device-error')).toHaveCount(0);
    expect((await outputs(electronApp)).used).toEqual(['phones', 'default', 'phones', 'phones', 'phones']);

    await page.getByRole('button', { name: /^(Open the sound settings|Change device in System Preferences)$/ }).click();
    if (process.platform !== 'linux') await expect.poll(async () => (await outputs(electronApp)).opened).toEqual([process.platform === 'win32' ? 'ms-settings:sound' : 'x-apple.systempreferences:com.apple.preference.sound']);
  });
});
