import type { Page } from '@playwright/test';
import { RECORDING_WINDOWS_MESSAGE } from '../../src/shared/preview/preview-limitations';
import { openPanel } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { WINDOWS } from './this-computer';
import { compose, heard, PARTS, play, type Studio } from './tones';

/** Studio does not record on Windows yet. It says so wherever a musician would record, and nothing opens an input. */
test.describe('Recording where Studio does not record yet', () => {
  test.skip(!isolated || !WINDOWS, 'Dedicated isolated native runner on Windows required');
  test.setTimeout(120_000);

  test('the Recorder, Settings and the tools say so in plain words, no input is opened, and the song plays on', async ({ page, electronApp }, info) => {
    await electronApp.evaluate(() => {
      const { Socket } = process.getBuiltinModule('node:net'), { write } = Socket.prototype;
      const opened: string[] = (globalThis as unknown as { opened: string[] }).opened = [];
      Socket.prototype.write = function (this: InstanceType<typeof Socket>, ...all: unknown[]) {
        const call = /"(audio\.(startInputMonitoring|startRecording|probeInputOnset))"/.exec(String(all[0]));
        if (call) opened.push(call[1]!);
        return (write as (...every: unknown[]) => boolean).apply(this, all);
      } as typeof write;
    });
    await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await play(page);
    const usual = (await heard(page, 1)).level;
    expect(usual).toBeGreaterThan(-40);
    const on = await page.evaluate(() => (window as unknown as { electronAPI: { pluginManager: { setEnabled(id: string, on: boolean): Promise<{ success: boolean }> } } }).electronAPI.pluginManager.setEnabled('@signalsandsorcery/recorder', true));
    expect(on.success).toBe(true);
    await openPanel(page, 'recorder');
    await expect(page.getByTestId('recording-preview-notice')).toContainText(RECORDING_WINDOWS_MESSAGE);
    await expect(page.getByTestId('recording-preview-record-button')).toBeDisabled();

    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByText('Audio In / Out', { exact: true }).click();
    await expect(page.getByText(RECORDING_WINDOWS_MESSAGE).last()).toBeVisible();
    await page.keyboard.press('Escape');

    const start = (page: Page) => page.evaluate(() => (window as unknown as Studio).electronAPI.tools.execute('recording_start', {}));
    const answer = JSON.stringify(await start(page));
    expect(answer).toContain(RECORDING_WINDOWS_MESSAGE);
    expect(await electronApp.evaluate(() => (globalThis as unknown as { opened: string[] }).opened), 'no input is opened').toEqual([]);
    expect(Math.abs((await heard(page, 1)).level - usual), 'the song plays on').toBeLessThan(0.5);
  });
});
