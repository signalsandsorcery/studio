/** The first effect of a track is put in, and the last one taken out, while a note sounds: the sound goes over without a click. */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { openNewProject } from './helpers/page-host';
import { listenAtSpeakers, loudest, type Speakers } from './helpers/speakers';
import { SYNTH } from '../flows/studio-page';

type Lab = Speakers & { electronAPI: {
  pluginHost: { invoke(plugin: string, method: string, args: unknown[]): Promise<unknown> };
  deck: { play(deck: string): Promise<{ success: boolean }> };
} };

test('effect-switch: the first effect comes and the last one goes without a click @web', async ({ page }) => {
  test.setTimeout(60_000);
  await listenAtSpeakers(page);
  const { plugin } = await openNewProject(page, 'Switch');
  // The change comes at another moment for each track: a click that depends on it is not missed by luck.
  const ids: string[] = [];
  for (const name of ['One', 'Two', 'Three', 'Four']) {
    const { id } = await plugin<{ id: string }>('createTrack', [{ name, meta: { presetId: 'lead-soft-sine' } }]);
    await plugin('writeMidiClip', [id, { notes: [{ pitch: 57, velocity: 100, startBeat: 0, durationBeats: 16 }] }]);
    ids.push(id);
  }
  expect(await page.evaluate(() => (window as unknown as Lab).electronAPI.deck.play('loop-a'))).toMatchObject({ success: true });
  expect((await loudest(page, 1000))[0], 'the note sounds').toBeGreaterThan(-40);
  /** The sharpest corner of the waveform while `method` is called, beside the sharpest of the undisturbed note: about 1 without a click. */
  const corner = (method: string, args: unknown[]) => page.evaluate(async ([p, m, a]) => {
    const lab = window as unknown as Lab;
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const listen = async (act: () => Promise<unknown>) => {
      const { read, close } = lab.record();
      await wait(300);
      await act();
      await wait(500);
      close();
      const x = read();
      const from = x.findIndex((sample) => sample !== 0) + 2;
      return x.reduce((most, sample, i) => (i <= from ? most : Math.max(most, Math.abs(sample - 2 * x[i - 1] + x[i - 2]))), 0);
    };
    const calm = await listen(() => wait(0));
    return (await listen(() => lab.electronAPI.pluginHost.invoke(p, m, a))) / calm;
  }, [SYNTH, method, args] as const);
  for (const id of ids) expect(await corner('loadTrackExternalFx', [id, 'web-reverb']), 'the first effect').toBeLessThan(2);
  expect(await corner('removeTrackExternalFx', [ids[0], 0]), 'the last effect').toBeLessThan(2);
  expect(await corner('loadTrackExternalFx', [ids[0], 'web-reverb']), 'and once more').toBeLessThan(2);
});
