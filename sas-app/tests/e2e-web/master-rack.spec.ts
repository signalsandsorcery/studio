/** The master's limiter on Web, measured at the speakers of a playing page: nothing may be louder than its ceiling. */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';
import { listenAtSpeakers, type Speakers } from './helpers/speakers';

type Lab = {
  electronAPI: {
    pluginHost: { invoke(pluginId: string, method: string, args?: unknown[]): Promise<unknown> };
    masterMonitor: {
      applyPersisted(snapshot: unknown): Promise<{ success: boolean }>;
      getStatus(): Promise<{ active: boolean; fx: { pluginId: string }[] }>;
    };
  };
  __SAS_BROWSER_AUDIO__: { play(): Promise<{ success: boolean }>; stop(): void };
};

test('master rack: short loud hits stay under the limiter\'s ceiling @web', async ({ page }) => {
  test.setTimeout(180_000);
  await listenAtSpeakers(page);
  await bootstrapWorkstation(page);
  const call = (method: string, ...args: unknown[]): Promise<unknown> => page.evaluate(([name, list]) =>
    (window as unknown as Lab).electronAPI.pluginHost.invoke('@signalsandsorcery/synth-generator', name, list), [method, args] as const);
  const { id } = (await call('createTrack', { name: 'Hits', meta: { presetId: 'bass-funky-pluck' } })) as { id: string };
  await call('writeMidiClip', id, { notes: Array.from({ length: 32 }, (_, i) => ({ pitch: 40 + (i % 3) * 12, velocity: 127, startBeat: i / 2, durationBeats: 0.2 })) });
  expect(await page.evaluate(() => (window as unknown as Lab).__SAS_BROWSER_AUDIO__.play())).toMatchObject({ success: true });

  /** The loudest single sample of three seconds, in dB. */
  const loudest = (tab: Page): Promise<number> => tab.evaluate(async () => {
    const recorder = (window as unknown as Speakers).record();
    await new Promise((resolve) => setTimeout(resolve, 3500));
    const samples = recorder.read();
    recorder.close();
    if (samples.length < 96_000) throw new Error(`Only ${samples.length} samples were heard`);
    return 20 * Math.log10(Math.max(1e-6, samples.reduce((most, x) => Math.max(most, Math.abs(x)), 0)));
  });
  const master = async (fx: unknown[]): Promise<void> => {
    expect(await page.evaluate((to) => (window as unknown as Lab).electronAPI.masterMonitor.applyPersisted({ version: 1, fx: to }), fx)).toMatchObject({ success: true });
    await page.waitForTimeout(1000);
  };
  await expect.poll(() => loudest(page), 'it plays').toBeGreaterThan(-40);
  const plain = await loudest(page);
  const ceiling = Math.max(-24, Math.round(plain) - 12);
  await master([{ pluginId: 'web-limiter-2', enabled: true, params: { ceilingDb: ceiling, releaseMs: 60 } }]);
  expect(await page.evaluate(() => (window as unknown as Lab).electronAPI.masterMonitor.getStatus())).toMatchObject({ active: true, fx: [{ pluginId: 'web-limiter-2' }] });
  const limited = await loudest(page);
  console.log(`without ${plain.toFixed(2)} dB, ceiling ${ceiling} dB, with ${limited.toFixed(2)} dB`);
  expect(limited, 'no sample is over the ceiling').toBeLessThan(ceiling + 0.1);
  expect(limited, 'and it is still heard').toBeGreaterThan(ceiling - 3);
  await master([]);
  expect(Math.abs(await loudest(page) - plain), 'taken off again').toBeLessThan(1);
});
