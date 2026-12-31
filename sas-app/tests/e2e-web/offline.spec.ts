/** Studio keeps working when the connection goes: what a song needs later is here already, or is said and comes back. */
import type { Page } from '@playwright/test';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { openNewProject } from './helpers/page-host';

type Lab = Window & { sasOffline?: boolean; electronAPI: {
  deck: { play(): Promise<{ success: boolean }>; unmute(): Promise<unknown> };
  masterMonitor: { getLevels(): Promise<{ peakLeft: number; peakRight: number }> };
} };

/** One part that sounds all the time, and what the output reads at its loudest over a second. */
async function song(page: Page) {
  const { plugin } = await openNewProject(page, 'Offline');
  const { id } = await plugin<{ id: string }>('createTrack', [{ name: 'Tone', role: 'lead' }]);
  await plugin('writeMidiClip', [id, { notes: Array.from({ length: 64 }, (_, i) => ({ pitch: 40, velocity: 100, startBeat: i / 4, durationBeats: 0.25 })) }]);
  const play = () => page.evaluate(async () => {
    const { deck } = (window as unknown as Lab).electronAPI;
    await deck.unmute();
    return (await deck.play()).success;
  });
  const loudest = () => page.evaluate(async () => {
    await new Promise((resolve) => setTimeout(resolve, 800));
    let peak = 0;
    for (let i = 0; i < 25; i += 1) {
      const now = await (window as unknown as Lab).electronAPI.masterMonitor.getLevels();
      peak = Math.max(peak, now.peakLeft, now.peakRight);
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    return peak;
  });
  const fade = () => plugin('setTrackVolumeAutomation', [id, [{ time: 0, db: -60 }, { time: 8, db: -60 }]]);
  return { plugin, play, loudest, fade };
}
/** Requests for audio code pass by `page.route` in some browsers, so the load itself is refused here. Not the sound engine's: without it nothing plays at all. */
async function connection(page: Page, here: boolean) {
  await page.addInitScript((offline) => {
    const load = AudioWorklet.prototype.addModule;
    (window as unknown as Lab).sasOffline = offline;
    AudioWorklet.prototype.addModule = function addModule(this: AudioWorklet, ...args: Parameters<typeof load>) {
      const refused = (window as unknown as Lab).sasOffline && !/\/(sampler|instruments)\//.test(String(args[0]));
      return refused ? Promise.reject(new DOMException("Unable to load a worklet's module.", 'AbortError')) : load.apply(this, args);
    };
  }, !here);
  return (now: boolean) => page.evaluate((offline) => { (window as unknown as Lab).sasOffline = offline; }, !now);
}

test('offline: a song that plays takes its first fade without a connection @web', async ({ page }) => {
  const connected = await connection(page, true);
  const { play, loudest, fade } = await song(page);
  expect(await play()).toBe(true);
  const plain = await loudest();
  expect(plain).toBeGreaterThan(0.01);
  await connected(false);
  // A page served from this computer has no sign-in, so it asks for that again now and then: not what is tested here.
  await page.route('**/*', (route) => (route.request().url().endsWith('/s/_/config.json') ? route.fallback() : route.abort('internetdisconnected')));
  await fade();
  await expect.poll(loudest).toBeLessThan(plain * 0.1);
  await expect(page.getByTestId('browser-toast-item')).toHaveCount(0);
});

test('offline: a fade that cannot be loaded is said once, and is heard when the connection is back @web', async ({ page }) => {
  const connected = await connection(page, false);
  const { plugin, play, loudest, fade } = await song(page);
  expect(await play()).toBe(true);
  const plain = await loudest();
  await fade();
  await plugin('createTrack', [{ name: 'Another' }]);
  const notice = page.getByTestId('browser-toast-item').filter({ hasText: 'fades are not heard' });
  await expect(notice).toHaveCount(1);
  expect(await loudest()).toBeGreaterThan(plain * 0.5);
  await connected(true);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(loudest).toBeLessThan(plain * 0.1);
});
