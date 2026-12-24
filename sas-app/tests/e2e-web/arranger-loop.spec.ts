/** The loop on the Arranger's ruler: the marked bars repeat in time, each pass as the one before, until the loop is switched off. */
import type { Page } from '@playwright/test';
import type { ArrangementIpcReply, ArrangementPlayheadSample, ArrangementViewState } from '../../src/shared/types/arrangement-editor.types';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { apiReady } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';
import { listenAtSpeakers, type Speakers } from './helpers/speakers';

test.skip(process.env.WEB_STUDIO_SAMPLER !== '1', 'Requires the Grimoire Web build');
const BASS = '@signalsandsorcery/bass-generator';
type Lab = { electronAPI: {
  deck: { setGlobalBPM(bpm: number): Promise<unknown> };
  pluginHost: { invoke<T>(plugin: string, method: string, args: unknown[], scene?: string): Promise<T> };
  projectBinding: {
    getCurrentProject(): Promise<{ project: { activeSceneId: string } }>;
    createScene(name: string): Promise<{ sceneId: string }>;
  };
  arrangement: {
    getView(): Promise<ArrangementIpcReply<ArrangementViewState>>;
    getPosition(): Promise<ArrangementIpcReply<ArrangementPlayheadSample>>;
    setLoopRange(loop: { startBeat: number; endBeat: number; enabled: boolean }): Promise<ArrangementIpcReply<ArrangementViewState>>;
  };
} };

/** Two scenes of four seconds: a low note on each beat, then a higher one. */
async function song(page: Page): Promise<void> {
  await listenAtSpeakers(page);
  await page.reload();
  await apiReady(page);
  await openNewProject(page, 'Loop');
  await page.evaluate(async (bass) => {
    const { deck, pluginHost, projectBinding } = (window as unknown as Lab).electronAPI;
    await deck.setGlobalBPM(240);
    const first = (await projectBinding.getCurrentProject()).project.activeSceneId;
    for (const [scene, pitch] of [[first, 36], [(await projectBinding.createScene('Second')).sceneId, 48]] as const) {
      const { id } = await pluginHost.invoke<{ id: string }>(bass, 'createTrack', [{ name: `Low ${pitch}` }], scene);
      const notes = Array.from({ length: 16 }, (_, beat) => ({ pitch: pitch + (beat % 4), velocity: 110, startBeat: beat, durationBeats: 0.5 }));
      await pluginHost.invoke(bass, 'writeMidiClip', [id, { notes }], scene);
    }
  }, BASS);
  await page.getByRole('button', { name: 'Show arranger' }).click();
  await page.getByTestId('arrangement-start').click();
  await expect(page.getByTestId('arrangement-mode')).toHaveText('Arranging');
}
const loopNow = (page: Page) => page.evaluate(async () => {
  const view = await (window as unknown as Lab).electronAPI.arrangement.getView();
  return view.ok ? view.data.loop : null;
});
const setLoop = (page: Page, startBeat: number, endBeat: number, enabled = true) => page.evaluate(
  (loop) => (window as unknown as Lab).electronAPI.arrangement.setLoopRange(loop), { startBeat, endBeat, enabled });
/** Where the playhead was, in beats, every 20 ms. */
const places = (page: Page, ms: number): Promise<number[]> => page.evaluate(async (time) => {
  const seen: number[] = [];
  for (const end = performance.now() + time; performance.now() < end; await new Promise((resolve) => setTimeout(resolve, 20))) {
    const at = await (window as unknown as Lab).electronAPI.arrangement.getPosition();
    if (at.ok && at.data.playing) seen.push(at.data.positionSeconds * 4);
  }
  return seen;
}, ms);

test('arranger-loop: the marked bars repeat, every pass the same to the sample @web', async ({ page }) => {
  test.setTimeout(120_000);
  await song(page);
  // Six beats across the border of the two scenes: 1.5 seconds a pass.
  expect(await setLoop(page, 13, 19)).toMatchObject({ ok: true, data: { loop: { startBeat: 13, endBeat: 19, enabled: true } } });
  await page.getByTestId('arrangement-play').click();
  await expect(page.getByTestId('arrangement-play')).toHaveText('Stop', { timeout: 15_000 });
  // It rolls in from the start of the song, then stays in the loop.
  await expect.poll(async () => (await places(page, 40)).at(-1) ?? 0, { timeout: 15_000 }).toBeGreaterThan(13.5);
  const heard = await page.evaluate(async () => {
    const recorder = (window as unknown as Speakers).record();
    await new Promise((resolve) => setTimeout(resolve, 7000));
    recorder.close();
    const rate = new AudioContext().sampleRate;
    const samples = recorder.read();
    const pass = Math.round(1.5 * rate);
    const loudness = (from: number, minus = 0): number => {
      let sum = 0;
      for (let i = from; i < from + pass; i += 1) sum += (samples[i]! - (minus ? samples[i + minus]! : 0)) ** 2;
      return 10 * Math.log10(Math.max(1e-12, sum / pass));
    };
    const from = Math.round(rate / 2);
    return { loud: loudness(from), apart: [0, 1, 2].map((i) => loudness(from + i * pass, pass)) };
  });
  expect(heard.loud, 'it is heard').toBeGreaterThan(-40);
  for (const apart of heard.apart) expect(apart, `a pass less the next one, in dB: ${JSON.stringify(heard)}`).toBeLessThan(heard.loud - 40);
  const seen = await places(page, 3200);
  expect(Math.min(...seen)).toBeGreaterThanOrEqual(13);
  expect(Math.max(...seen)).toBeLessThan(19);
  const back = seen.filter((beat, i) => i > 0 && beat < seen[i - 1]!).length;
  expect([2, 3], 'times it went back in 3.2 seconds').toContain(back);
});

test('arranger-loop: the button on the ruler loops the song, and off again it plays to the end @web', async ({ page }) => {
  test.setTimeout(120_000);
  await song(page);
  expect(await loopNow(page)).toEqual({ startBeat: 0, endBeat: 32, enabled: false });
  const button = page.locator('[data-sas-part="loop-toggle"]');
  await button.click();
  await expect.poll(() => loopNow(page)).toEqual({ startBeat: 0, endBeat: 32, enabled: true });
  await page.getByTestId('arrangement-play').click();
  await expect(page.getByTestId('arrangement-play')).toHaveText('Stop', { timeout: 15_000 });
  await page.waitForTimeout(9500); // the song is eight seconds long
  const second = await places(page, 60);
  expect(second.at(-1), 'it plays the song again').toBeGreaterThan(0);
  expect(second.at(-1)).toBeLessThan(24);
  // While it plays, the loop is taken off: the song goes on from there and ends.
  await button.click();
  await expect.poll(() => loopNow(page)).toMatchObject({ enabled: false });
  expect((await places(page, 60)).at(-1), 'it goes on where it was').toBeGreaterThan(second.at(-1)!);
  await expect(page.getByTestId('arrangement-play')).toHaveText('Play', { timeout: 15_000 });
});

test('arranger-loop: a loop outside the song is refused, and one behind the playhead waits @web', async ({ page }) => {
  test.setTimeout(120_000);
  await song(page);
  expect(await setLoop(page, 8, 8)).toMatchObject({ ok: false, error: 'The loop must end after it starts, inside the arrangement.' });
  expect(await setLoop(page, 40, 48)).toMatchObject({ ok: false });
  expect(await loopNow(page)).toEqual({ startBeat: 0, endBeat: 32, enabled: false });
  await setLoop(page, 0, 4);
  await page.evaluate(() => (window as unknown as { electronAPI: { arrangement: { seek(at: number): Promise<unknown> } } }).electronAPI.arrangement.seek(5));
  await page.getByTestId('arrangement-play').click();
  await expect(page.getByTestId('arrangement-play')).toHaveText('Stop', { timeout: 15_000 });
  expect(Math.min(...await places(page, 1000))).toBeGreaterThanOrEqual(20);
});
