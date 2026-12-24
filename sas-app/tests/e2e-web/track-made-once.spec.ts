/** A song's tracks are drawn and played: each sound is made once, whatever rate the loudspeaker runs at. */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { openNewProject } from './helpers/page-host';
import { startArrangement } from './helpers/studio-harness';

test.skip(process.env.WEB_STUDIO_SAMPLER !== '1', 'Requires the Grimoire Web build');
const TRACKS = 5;
const SYNTH = '@signalsandsorcery/synth-generator';
type Lab = { electronAPI: {
  pluginHost: { invoke<T>(plugin: string, method: string, args: unknown[], scene?: string): Promise<T> };
  projectBinding: { getCurrentProject(): Promise<{ project: { activeSceneId: string } }> };
}; asked: number[]; live: AudioContext };

for (const rate of [44_100, 48_000]) {
  test(`track-made-once: at ${rate} Hz a track that was drawn is played, and after a change only that one is made @web`, async ({ page }) => {
    test.setTimeout(90_000);
    await page.addInitScript((sampleRate) => {
      const lab = window as unknown as Lab;
      lab.asked = [];
      const Audio = window.AudioContext;
      window.AudioContext = class extends Audio { constructor(options?: AudioContextOptions) { super({ ...options, sampleRate }); lab.live = this; } };
      const Real = window.Worker;
      window.Worker = class extends Real {
        postMessage(message: { job?: { rate?: number; sampleRate?: number } }, ...rest: unknown[]): void {
          if (message.job) lab.asked.push(message.job.sampleRate ?? message.job.rate ?? 0);
          (super.postMessage as (...all: unknown[]) => void)(message, ...rest);
        }
      };
    }, rate);
    await openNewProject(page, `Once ${rate}`);
    const first = await page.evaluate(async ({ plugin, tracks }) => {
      const { pluginHost, projectBinding } = (window as unknown as Lab).electronAPI;
      const scene = (await projectBinding.getCurrentProject()).project.activeSceneId;
      let id = '';
      for (let i = 0; i < tracks; i += 1) {
        ({ id } = await pluginHost.invoke<{ id: string }>(plugin, 'createTrack', [{ name: `S${i}`, role: 'lead' }], scene));
        await pluginHost.invoke(plugin, 'writeMidiClip', [id, { notes: [{ pitch: 50 + i, velocity: 80, startBeat: 0, durationBeats: 8 }] }], scene);
      }
      return { id, scene };
    }, { plugin: SYNTH, tracks: TRACKS });
    const asked = () => page.evaluate(() => (window as unknown as Lab).asked);
    await page.evaluate(() => { (window as unknown as Lab).asked = []; });
    await startArrangement(page);
    await expect(page.getByTestId('arrangement-mode')).toHaveText('Arranging');
    // Drawn, before anything is played.
    await expect.poll(async () => (await asked()).length, { timeout: 20_000 }).toBe(TRACKS);
    await page.getByTestId('arrangement-play').click();
    await expect(page.getByTestId('arrangement-play')).toHaveText('Stop');
    await page.waitForTimeout(1500);
    expect(await asked()).toEqual(Array.from({ length: TRACKS }, () => rate));
    expect(await page.evaluate(() => (window as unknown as Lab).live.sampleRate)).toBe(rate);

    await page.evaluate(({ plugin, id, scene }) => (window as unknown as Lab).electronAPI.pluginHost
      .invoke(plugin, 'writeMidiClip', [id, { notes: [{ pitch: 72, velocity: 80, startBeat: 0, durationBeats: 8 }] }], scene), { plugin: SYNTH, ...first });
    await expect.poll(async () => (await asked()).length).toBe(TRACKS + 1);
    await page.waitForTimeout(1500);
    expect(await asked()).toHaveLength(TRACKS + 1);
  });
}
