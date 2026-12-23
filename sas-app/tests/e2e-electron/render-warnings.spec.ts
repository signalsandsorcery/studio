import { existsSync } from 'node:fs';
import type { ElectronApplication } from '@playwright/test';
import { openPanel, SYNTH } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { compose, panel, PARTS } from './tones';

/** From now on every render's answer names this track's plug-in as one whose last settings the engine did not get in time. */
const pluginDidNotAnswer = (app: ElectronApplication, trackId: string): Promise<void> => app.evaluate((_, trackId) => {
  const { Socket } = process.getBuiltinModule('node:net');
  const { write, emit } = Socket.prototype;
  const renders = new Set<unknown>();
  Socket.prototype.write = function (this: InstanceType<typeof Socket>, data: unknown, ...rest: unknown[]) {
    if (typeof data === 'string' && /"method":"[^"]*[rR]ender/.test(data)) for (const line of data.split('\n').filter(Boolean)) {
      const { id, method } = JSON.parse(line) as { id: unknown; method?: string };
      if (method && /render/i.test(method)) renders.add(id);
    }
    return (write as (...all: unknown[]) => boolean).call(this, data, ...rest);
  } as typeof write;
  Socket.prototype.emit = function (this: InstanceType<typeof Socket>, event: string, ...args: unknown[]) {
    if (event === 'data' && renders.size && Buffer.isBuffer(args[0]) && args[0].at(-1) === 10) {
      args[0] = Buffer.from(args[0].toString('utf8').split('\n').map(line => {
        if (!line.startsWith('{')) return line;
        const message = JSON.parse(line) as { id?: unknown; result?: Record<string, unknown> };
        if (message.id === undefined || !renders.delete(message.id) || !message.result) return line;
        const pluginNotices = [{ slotId: '', trackId, ownerId: trackId, code: 'pluginStateNotRead' }];
        Object.assign(message.result, { pluginNotices });
        if (message.result.data && typeof message.result.data === 'object') Object.assign(message.result.data, { pluginNotices });
        return JSON.stringify(message);
      }).join('\n'));
    }
    return (emit as (...all: unknown[]) => boolean).call(this, event, ...args);
  } as typeof emit;
}, trackId);

test.describe('What a render could not get in time, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(120_000);

  test('the page says it after a track freeze, a scene freeze and a scene export', async ({ page, electronApp }, info) => {
    const { sceneId, ids } = await compose(page, name => info.outputPath(name), PARTS);
    await pluginDidNotAnswer(electronApp, ids[0]!);
    const filePath = info.outputPath('Scene.wav');
    await electronApp.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as typeof dialog.showSaveDialog;
    }, filePath);
    const told = async (title: string, again: RegExp) => {
      const toast = page.getByRole('status').filter({ hasText: title }).last();
      await expect(toast).toContainText('did not answer in time', { timeout: 30_000 });
      await expect(toast).toContainText(again);
      await toast.locator('..').getByRole('button', { name: 'Close' }).click();
      await expect(page.getByRole('status').filter({ hasText: title })).toHaveCount(0);
    };

    await openPanel(page, 'scenes');
    await page.locator(`[data-testid$="-export-audio-btn-${sceneId}"]`).click();
    await told('Audio exported', /Export again/);
    expect(existsSync(filePath)).toBe(true);

    await openPanel(page, 'synths');
    const row = page.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${ids[0]}"]`);
    await row.getByTestId('sdk-fx-button').click();
    await row.getByTestId('sdk-drawer-tab-freeze').click();
    await row.getByTestId('sdk-freeze-primary').click();
    await told('Track frozen', /freeze it again/);
    const state = () => panel(page, SYNTH, sceneId, 'getTrackFreezeState', ids[0]) as Promise<{ frozen: boolean }>;
    expect((await state()).frozen).toBe(true);
    await row.getByTestId('sdk-freeze-primary').click(); // Unfreeze
    await expect.poll(async () => (await state()).frozen).toBe(false);

    await openPanel(page, 'scenes');
    await page.locator(`[data-testid$="-freeze-btn-${sceneId}"]`).click();
    await told('Scene frozen', /freeze it again/);
    expect((await state()).frozen).toBe(true);
  });
});
