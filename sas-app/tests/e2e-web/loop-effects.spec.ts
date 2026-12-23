/** The loop transitions' effects (Desktop renders them in its audio tool): made in the page, placed as a loop, heard. */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { deck, pulseLoop, sampleTracks } from '../flows/sample-track';
import { apiReady, project, type Studio } from '../flows/studio-page';
import { answerFileChooser } from './helpers/file-chooser';
import { openNewProject } from './helpers/page-host';

const LOOPS = '@signalsandsorcery/loops';
type Lab = Studio & {
  electronAPI: { undo: Record<'undo' | 'redo', () => Promise<unknown>> };
  __SAS_BROWSER_AUDIO__: { getState: () => { positionBeats: number } };
};
const call = <T>(page: Page, method: string, ...args: unknown[]): Promise<T> => page.evaluate(
  ([plugin, name, list]) => (window as unknown as Lab).electronAPI.pluginHost.invoke(plugin, name, list), [LOOPS, method, args] as const) as Promise<T>;

/** The track's loudest reading in the scene's first and last bar, in dB, over one loop of `beats`. */
const ends = (page: Page, id: string, beats: number): Promise<{ first: number; last: number }> => page.evaluate(async ([plugin, track, length]) => {
  const lab = window as unknown as Lab;
  const seen = { first: -120, last: -120 };
  const at = (): number => lab.__SAS_BROWSER_AUDIO__.getState().positionBeats;
  const from = at();
  for (let now = from; now >= from && now < from + length + 1; now = at()) {
    const levels = await lab.electronAPI.pluginHost.invoke(plugin, 'getTrackLevels', []) as { trackId: string; peakDb: number }[];
    const level = levels.find(one => one.trackId === track)?.peakDb ?? -120;
    const beat = now % length;
    if (beat >= 0.7 && beat < 1.9) seen.first = Math.max(seen.first, level);
    if (beat >= length - 3.3 && beat < length - 2.1) seen.last = Math.max(seen.last, level);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return seen;
}, [LOOPS, id, beats] as const);

test('loop effects: a filtered copy of a loop fades out of the lows, is undone, and plays again after a reload @web', async ({ page }) => {
  test.setTimeout(150_000);
  await openNewProject(page, 'Loop effects');
  const { tempo } = await project(page);
  await answerFileChooser(page)([{ name: `pulse_${tempo - 20}bpm.wav`, bytes: pulseLoop(tempo - 20, 1, 220) }],
    () => page.getByTestId('import-sample-button').click());
  await expect.poll(async () => (await sampleTracks(page)).length, { timeout: 30_000 }).toBe(1);
  const [plain] = await sampleTracks(page);
  const { sampleId } = await call<{ sampleId: string }>(page, 'getSampleTrackInfo', plain.id);
  const { bars } = await call<{ bars: number }>(page, 'getMusicalContext');

  const made: Record<string, { id: string; filename: string }> = {};
  for (const effect of ['stutter', 'chopped', 'delay', 'tape-stop', 'filter']) {
    made[effect] = await call(page, 'renderSampleEffect', sampleId, { effect, bars, bpm: tempo });
    expect(made[effect]).toMatchObject({ filename: `pulse_${tempo - 20}bpm_${effect}.wav`, durationSeconds: expect.closeTo(bars * 240 / tempo, 3) });
  }
  const { id } = await call<{ id: string }>(page, 'createSampleTrack', (await call<{ id: string }>(page, 'fitSampleToScene', made.filter.id)).id);

  await deck(page, 'play');
  await expect.poll(async () => (await ends(page, plain.id, bars * 4)).first, { timeout: 30_000 }).toBeGreaterThan(-30);
  const dry = await ends(page, plain.id, bars * 4);
  expect(Math.abs(dry.first - dry.last)).toBeLessThan(3);
  const swept = await ends(page, id, bars * 4);
  expect(Math.abs(swept.first - dry.first)).toBeLessThan(3);
  expect(swept.first - swept.last).toBeGreaterThan(20);

  await page.evaluate(() => (window as unknown as Lab).electronAPI.undo.undo());
  expect(await sampleTracks(page)).toHaveLength(1);
  await page.evaluate(() => (window as unknown as Lab).electronAPI.undo.redo());
  expect(await sampleTracks(page)).toHaveLength(2);
  await deck(page, 'stop');

  await page.reload();
  await apiReady(page);
  await deck(page, 'play');
  await expect.poll(async () => (await ends(page, id, bars * 4)).first, { timeout: 30_000 }).toBeGreaterThan(-30);
  const again = await ends(page, id, bars * 4);
  expect(again.first - again.last).toBeGreaterThan(20);
  await deck(page, 'stop');
});
