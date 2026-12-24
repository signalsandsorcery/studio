import type { IpcMainInvokeEvent } from 'electron';
import { apiReady, openPanel } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { compose } from './tones';

type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

test.describe('The strip of a panel’s bus', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('comes without pushing the tracks below it away from under the pointer', async ({ page, electronApp }, info) => {
    await compose(page, name => info.outputPath(name), [['synth', 480, 0.1]]);
    // The bus is read slowly, so that the tracks are there before its strip.
    await electronApp.evaluate(({ ipcMain }) => {
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers;
      const invoke = handlers.get('pluginHost:invoke')!;
      handlers.set('pluginHost:invoke', async (event, ...args) => {
        if (args.includes('getPanelBusState')) await new Promise((later) => { setTimeout(later, 3000); });
        return invoke(event, ...args);
      });
    });
    await page.reload();
    await apiReady(page);
    await openPanel(page, 'synths');
    const panel = page.getByTestId('accordion-section-synths');
    const [strip, place, row] = [panel.getByTestId('panel-master-strip'), panel.getByTestId('panel-master-strip-place'), panel.getByTestId('sdk-track-row')];
    const below = async (): Promise<number> => (await row.boundingBox())!.y - (await panel.boundingBox())!.y;
    await expect(place).toHaveCount(1);
    await expect(row).toBeVisible();
    const before = await below();
    expect(await strip.count(), 'measured while the bus is still read').toBe(0);
    await expect(strip).toBeVisible({ timeout: 10_000 });
    expect(await below()).toBeCloseTo(before, 0);
  });
});
