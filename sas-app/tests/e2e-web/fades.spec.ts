/** Changes while it plays are heard as fades in every browser, also in the one whose page clock runs behind the sound. */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';
import { lastStep, listenAtSpeakers, type Speakers } from './helpers/speakers';

const BASS = '@signalsandsorcery/bass-generator';

type Lab = Speakers & {
  electronAPI: { pluginHost: { invoke: (plugin: string, method: string, args: unknown[]) => Promise<unknown> } };
  __SAS_BROWSER_AUDIO__: { play: () => Promise<{ success: boolean }>; setMuted: (muted: boolean) => unknown };
};

const call = (page: Page, method: string, ...args: unknown[]): Promise<unknown> =>
  page.evaluate(([plugin, m, a]) => (window as unknown as Lab).electronAPI.pluginHost.invoke(plugin, m, a), [BASS, method, args] as const);

test('a fader pulled down while its track plays fades the sound out: no click @web', async ({ page }) => {
  test.setTimeout(120_000);
  await listenAtSpeakers(page);
  await bootstrapWorkstation(page);
  const { id } = (await call(page, 'createTrack', { name: 'Low' })) as { id: string };
  await call(page, 'writeMidiClip', id, { notes: [{ pitch: 45, velocity: 110, startBeat: 0, durationBeats: 16 }] });
  await page.evaluate(async () => {
    const audio = (window as unknown as Lab).__SAS_BROWSER_AUDIO__;
    audio.setMuted(false);
    if (!(await audio.play()).success) throw new Error('Play refused');
  });
  await page.waitForTimeout(800);
  const steps: number[] = [];
  for (let i = 0; i < 4; i++) {
    steps.push(lastStep(await page.evaluate(async ([plugin, track]) => {
      const lab = window as unknown as Lab;
      const wait = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
      const level = (volume: number): Promise<unknown> => lab.electronAPI.pluginHost.invoke(plugin, 'setTrackVolume', [track, volume]);
      const { read, close } = lab.record();
      await wait(150);
      await level(0);
      await wait(400);
      const samples = read();
      close();
      await level(0.75);
      await wait(300);
      return samples;
    }, [BASS, id] as const)));
  }
  expect(Math.max(...steps), `the last sample before silence: ${steps.map((x) => x.toFixed(3)).join(', ')}`).toBeLessThan(0.05);
});
