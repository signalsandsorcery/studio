import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { openPanel } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { standIn, standInInput, type Hearing } from './stand-in-input';
import { allow, compose, panel, readWav, tool, type Studio } from './tones';

/**
 * Where a recorded take lies in its scene, by the exported sound. The input is a stand-in that hears a click on every beat
 * of the loop, at the moment the loop plays it (stand-in-input.ts): a take that lies where it was played has its clicks on
 * the beats. The engine's own cut, and what it says of its place, are not proven here.
 */

const RECORDER = '@signalsandsorcery/recorder';
type Api = Studio & { electronAPI: { pluginManager: { setEnabled(id: string, on: boolean): Promise<{ success: boolean }> } } };

async function studio(page: Page, app: ElectronApplication, folder: string, hearing: Hearing, bars = 1): Promise<string> {
  await allow(app);
  await standInInput(app, folder, { clicks: true, tellsPlace: true, ...hearing });
  expect((await page.evaluate(id => (window as unknown as Api).electronAPI.pluginManager.setEnabled(id, true), RECORDER)).success).toBe(true);
  const { sceneId } = await compose(page, name => name, []);
  await tool(page, 'scene_set_bars', { sceneId, barLength: bars });
  await openPanel(page, 'recorder');
  return sceneId;
}

/** Records until the loop has been round `wraps` times and then `after` ms more, or for `after` ms from Record. */
async function record(page: Page, app: ElectronApplication, wraps: number, after: number): Promise<void> {
  const at = page.getByTestId('recorder-panel');
  const cuts = async () => (await standIn(app)).calls.filter(call => call === 'boundary').length;
  const before = await cuts();
  await at.getByTestId('recorder-record-button').click();
  await expect.poll(cuts, { timeout: 20_000, intervals: [50] }).toBe(before + wraps);
  await page.waitForTimeout(after);
  await at.getByTestId('recorder-stop-button').click();
  await expect(at.getByTestId('recorder-status')).toHaveText('Ready to record', { timeout: 20_000 });
}

/** The moments, in seconds of the scene, at which each take clicks when it is exported alone. */
async function clicks(page: Page, sceneId: string, file: (name: string) => string): Promise<number[][]> {
  const tracks = await panel(page, RECORDER, sceneId, 'getPluginTracks') as { id: string }[];
  const heard: number[][] = [];
  for (const [i, { id }] of tracks.entries()) {
    await tool(page, 'dsl_track_mute', { trackId: id, mute: false });
    const output = file(`take-${i}.wav`);
    const { jobId } = await tool(page, 'export_track_audio', { track: id, output });
    await expect.poll(async () => (await tool(page, 'wait_for_job', { jobId, timeoutSeconds: 5 })).status, { timeout: 60_000 }).toBe('completed');
    const { rate, left } = readWav(output);
    const found: number[] = [];
    for (let n = 0; n < left.length; n++) if (Math.abs(left[n]!) > 0.01) { found.push(n / rate); n += Math.round(rate / 4); }
    heard.push(found);
  }
  return heard;
}

/** The beats of the scene a take clicks on, from 0. The scene's first may be missing: the take begins after it (recorder-clicks.spec.ts). Every click must be on one, to within 40 ms, as the moments here come by messages. */
function beats(found: number[]): number[] {
  for (const at of found) expect(Math.abs(at / 0.5 - Math.round(at / 0.5)) * 0.5, `a click at ${at.toFixed(3)} s`).toBeLessThan(0.04);
  return found.map(at => Math.round(at / 0.5));
}

test.describe('Where a take lies, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  test('a short take from an input that opens late has its clicks on the beats', async ({ page, electronApp }, info) => {
    const sceneId = await studio(page, electronApp, info.outputPath('store'), { slow: 370 });
    await record(page, electronApp, 0, 1700);
    const [take] = await clicks(page, sceneId, name => info.outputPath(name));
    // The scene waited for the input, so its second beat is there however late the input came.
    expect(beats(take!).filter(beat => beat > 0).slice(0, 2), `clicks at ${take}`).toEqual([1, 2]);
  });

  test('in a loop of bars 3 and 4 a take lies in bar 3', async ({ page, electronApp }, info) => {
    const sceneId = await studio(page, electronApp, info.outputPath('store'), { slow: 370, loop: { from: 4, length: 4 } }, 4);
    await tool(page, 'scene_set_loop_range', { sceneId, startBar: 2, endBar: 4 });
    await record(page, electronApp, 0, 1700);
    const [take] = await clicks(page, sceneId, name => info.outputPath(name));
    expect(beats(take!).slice(0, 2), `clicks at ${take}`).toEqual(expect.arrayContaining([9]));
    expect(Math.min(...beats(take!))).toBeGreaterThanOrEqual(8);
  });

  test('every pass is a take of its own, on the beats, and none is hidden behind another', async ({ page, electronApp }, info) => {
    const sceneId = await studio(page, electronApp, info.outputPath('store'), { slow: 370 });
    await record(page, electronApp, 2, 1200);
    const all = await clicks(page, sceneId, name => info.outputPath(name));
    expect(all.length, 'three passes').toBe(3);
    expect(beats(all[0]!).filter(beat => beat > 0), 'the first, from its second beat').toEqual([1, 2, 3]);
    for (const beat of [1, 2, 3]) expect(beats(all[1]!), 'the second is whole').toContain(beat);
    expect(beats(all[2]!), 'the third, until Stop').toEqual(expect.arrayContaining([1, 2]));
  });

  test('an input that is not open after a second: the scene does not start, the panel says why, and the input is closed when it comes', async ({ page, electronApp }, info) => {
    await studio(page, electronApp, info.outputPath('store'), { slow: 1500 });
    const at = page.getByTestId('recorder-panel');
    await at.getByTestId('recorder-record-button').click();
    await expect(at.getByTestId('recorder-status')).toHaveText('Opening the input…');
    await expect(at.getByTestId('recorder-error')).toHaveText(/^Recording did not work: The input was not open after a second\./, { timeout: 5_000 });
    await expect(at.getByTestId('recorder-status')).toHaveText('Ready to record');
    const { loopA } = await tool(page, 'sas_deck_snapshot', { nonce: Math.random() }) as { loopA: { playingSceneId: string | null } };
    expect(loopA.playingSceneId, 'the scene stands still').toBeNull();
    await expect.poll(async () => (await standIn(electronApp)).closed, { timeout: 5_000 }).toBe(1);
    expect((await standIn(electronApp)).calls, 'no take').not.toContain('start');
  });
});
