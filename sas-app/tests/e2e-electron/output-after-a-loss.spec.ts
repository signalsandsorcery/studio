import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { compose, master, PARTS } from './tones';

/**
 * The engine of these runs plays on a silent device and has no outputs to lose. So the machine's outputs are pretended
 * on the line between the app and the engine: three requests are answered here, and the loss is told as the engine tells
 * it. Everything above that line is the app as it is.
 */
type Outputs = { current: string | null; asked: string[]; lose(): void };
const pretend = (app: ElectronApplication) => app.evaluate(() => {
  const { Socket } = (process as any).getBuiltinModule('net');
  const port = Number(process.env.SAS_AUDIO_ENGINE_PORT);
  const devices = [['speakers', 'Speakers', true], ['headphones', 'Headphones', false], ['studio', 'Old studio box', false]]
    .map(([id, name, isDefault]) => ({ id, name, isDefault, channels: 2, rates: [48000], transport: 'usb' }));
  let line: any = null;
  const say = (message: object) => line.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`));
  const name = (id: string | null) => devices.find((d) => d.id === id)?.name;
  const outputs: Outputs = (globalThis as any).outputs = {
    current: 'speakers', asked: [],
    lose() {
      const device = name(outputs.current);
      outputs.current = null;
      say({ method: 'event.projectNotice', params: { kind: 'deviceLost', device, reason: 'died' } });
      say({ method: 'event.audioDevicesChanged', params: {} });
    },
  };
  const move = (id: string) => {
    const switched = outputs.current !== id;
    outputs.current = id;
    outputs.asked.push(id);
    return { success: true, switched, deviceName: name(id) };
  };
  const answers: Record<string, (params: any) => object> = {
    'audio.listOutputDevices': () => ({ devices, current: outputs.current }),
    'audio.useDevice': ({ id }) => id === 'studio'
      ? { success: false, error: 'Old studio box does not support 48000 Hz', reason: 'rateDiffers' } : move(id),
    'audio.useSystemDefaultDevice': () => move('speakers'),
  };
  const write = Socket.prototype.write;
  Socket.prototype.write = function (this: any, data: unknown, ...rest: unknown[]) {
    if (this.remotePort === port && typeof data === 'string') {
      line = this; // eslint-disable-line @typescript-eslint/no-this-alias
      const request = JSON.parse(data);
      const answer = answers[request.method];
      if (answer) {
        setImmediate(() => say({ id: request.id, result: answer(request.params ?? {}) }));
        return true;
      }
    }
    return write.call(this, data, ...rest);
  };
});
const outputs = (app: ElectronApplication) => app.evaluate(() => { const { current, asked } = (globalThis as any).outputs; return { current, asked: [...asked] }; });
const lose = (app: ElectronApplication) => app.evaluate(() => (globalThis as any).outputs.lose());
const settings = async (page: Page, open: boolean) => {
  if (open) {
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Audio In / Out' }).click();
  } else await page.getByTestId('settings-done').click();
  await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible({ visible: open });
};

test.describe('The audio output is lost', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('the app says so; a chosen output waits for the musician, the system default goes on by itself, once', async ({ electronApp: app, page }, info) => {
    test.setTimeout(120_000);
    await compose(page, (name) => info.outputPath(name), [PARTS[0]]);
    await page.getByTestId('deck-play-button').first().click();
    const plays = () => expect.poll(() => master(page), { timeout: 10_000, intervals: [20] }).toBeGreaterThan(-60);
    await plays();
    await pretend(app);
    const lost = page.getByText('No sound: audio output lost');
    const back = page.getByText('The song goes on at Speakers.');
    const list = page.getByTestId('audio-routing-output-device').getByRole('combobox');
    const silent = page.getByTestId('audio-routing-output-device-silent');
    const again = page.getByTestId('audio-routing-output-device-again');

    // An output chosen by name: the app says it is lost, moves nowhere, and plays there again on request.
    await settings(page, true);
    await list.selectOption({ value: 'headphones' });
    await expect.poll(async () => (await outputs(app)).current).toBe('headphones');
    await expect(list).toHaveValue('headphones');
    await expect(silent).toBeHidden();
    // One that the engine refuses: the app says why, and the chosen one stands.
    await list.selectOption({ value: 'studio' });
    await expect(page.getByText(/Old studio box does not support 48000 Hz/).first()).toBeVisible();
    await expect(list).toHaveValue('headphones');
    expect(await outputs(app)).toEqual({ current: 'headphones', asked: ['headphones'] });

    await lose(app);
    await expect(lost.first()).toBeVisible();
    await expect(page.getByText(/pick the output again in Settings → Audio/).first()).toBeVisible();
    await expect(silent).toContainText('Nothing is heard'); // Settings stayed open and follows
    await page.waitForTimeout(2_500);
    expect(await outputs(app)).toEqual({ current: null, asked: ['headphones'] });
    await expect(back).toHaveCount(0);
    await again.click();
    await expect.poll(() => outputs(app)).toEqual({ current: 'headphones', asked: ['headphones', 'headphones'] });
    await expect(silent).toBeHidden();

    // The system default: the song goes on there by itself.
    await list.selectOption({ value: 'default' });
    await expect.poll(async () => (await outputs(app)).current).toBe('speakers');
    await settings(page, false);
    const before = (await outputs(app)).asked.length;
    await lose(app);
    await expect(back.first()).toBeVisible();
    expect(await outputs(app)).toMatchObject({ current: 'speakers' });
    expect((await outputs(app)).asked).toHaveLength(before + 1);

    // Lost again right away: not a second time by itself; Settings has the button.
    await lose(app);
    await page.waitForTimeout(2_500);
    expect(await outputs(app)).toMatchObject({ current: null });
    expect((await outputs(app)).asked).toHaveLength(before + 1);
    await settings(page, true);
    await expect(list).toHaveValue('default');
    await again.click();
    await expect.poll(async () => (await outputs(app)).current).toBe('speakers');
    await expect(silent).toBeHidden();
    await plays();
  });
});
