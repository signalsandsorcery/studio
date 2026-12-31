/**
 * The sound that a track was given stays with it: the same one plays after a reload, and its row says so.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { apiReady, openPanel } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';
import { still } from './helpers/studio-harness';

test('web-preset-reload: a sound chosen by Shuffle, and one given by name, persist across reload @web', async ({ page }) => {
  const { plugin } = await openNewProject(page, 'Sounds that stay');
  const { id } = await plugin<{ id: string }>('createTrack', [{ name: 'Usual' }]);
  await plugin('writeMidiClip', [id, { notes: [{ pitch: 60, velocity: 100, startBeat: 0, durationBeats: 4 }] }]); // Shuffle waits for notes
  await plugin('createTrack', [{ name: 'Named', meta: { presetId: 'lead-bright-square' } }]);
  const sounds = (): Promise<Record<string, string | undefined>> => page.evaluate(async () => {
    type Api = { projectBinding: { getTracks(): Promise<{ tracks: { name: string; meta?: { presetId?: string } }[] }> } };
    const { tracks } = await (window as unknown as { electronAPI: Api }).electronAPI.projectBinding.getTracks();
    return Object.fromEntries(tracks.map((track) => [track.name, track.meta?.presetId]));
  });

  await openPanel(page, 'synths');
  const row = page.getByTestId('sdk-track-row-wrapper').filter({ hasText: 'Usual' });
  const shuffle = row.getByTestId('sdk-shuffle-button');
  await still(shuffle);
  const usual = (await sounds()).Usual;
  await shuffle.click();
  await expect.poll(async () => (await sounds()).Usual).not.toBe(usual);
  await still(shuffle);
  const chosen = await sounds();
  expect(chosen).toEqual({ Usual: expect.stringMatching(/./), Named: 'lead-bright-square' });

  await page.reload();
  await apiReady(page);
  await openPanel(page, 'synths');
  await still(shuffle);
  expect(await sounds()).toEqual(chosen);
});
