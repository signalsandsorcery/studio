/** By hand: a scene and a crossfade are deleted, and one Undo brings each back with the sound it had. */
import type { Page } from '@playwright/test';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { deck, listen } from '../flows/sample-track';
import { apiReady, openPanel, project } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';

const undo = (page: Page) => page.locator('button[aria-label^="Undo"]').first();
const heard = async (page: Page): Promise<number> => {
  await deck(page, 'play');
  const { peakDb } = await listen(page, 'master', 2500);
  await deck(page, 'stop');
  return peakDb;
};

test('scene-undo: a deleted scene comes back with one Undo, and sounds as before @web', async ({ page }) => {
  test.setTimeout(120_000);
  const { plugin } = await openNewProject(page, 'Two scenes');
  const { id } = await plugin<{ id: string }>('createTrack', [{ name: 'Lead', role: 'lead' }]);
  await plugin('writeMidiClip', [id, { notes: [0, 2, 4, 6, 8, 10, 12, 14].map((startBeat) => ({ pitch: 60, startBeat, durationBeats: 1, velocity: 110 })) }]);
  const first = (await project(page)).active_scene_id;
  const scenes = async () => (await project(page)).scenes.map((scene) => scene.id);
  const before = await heard(page);
  expect(before).toBeGreaterThan(-40);
  await page.evaluate(() => (window as unknown as { electronAPI: { projectBinding: { createScene(name: string): Promise<unknown> } } }).electronAPI.projectBinding.createScene('Second'));
  const both = await scenes();
  expect(both).toHaveLength(2);

  await page.getByTestId('vertical-scene-nav-delete-btn').first().click();
  await expect(page.getByTestId('scene-delete-confirm-message')).toContainText('Undo brings it back.');
  await page.getByTestId('scene-delete-confirm-modal').getByRole('button', { name: 'Delete' }).click();
  await expect.poll(scenes).toEqual(both.filter((scene) => scene !== first));
  expect(await heard(page)).toBeLessThan(-60);

  await undo(page).click();
  await expect.poll(scenes).toEqual(both);
  await expect.poll(async () => (await project(page)).active_scene_id).toBe(first);
  expect(Math.abs((await heard(page)) - before), 'as loud as before, in dB').toBeLessThan(1.5);
});

test('scene-undo: a deleted crossfade comes back whole with one Undo @web', async ({ page }) => {
  test.setTimeout(120_000);
  const { plugin } = await openNewProject(page, 'Crossfade');
  const ids: string[] = [];
  for (const name of ['Leaving', 'Coming']) {
    const { id } = await plugin<{ id: string }>('createTrack', [{ name, role: 'lead' }]);
    await plugin('writeMidiClip', [id, { notes: [0, 2, 4, 6, 8, 10, 12, 14].map((startBeat) => ({ pitch: 60, startBeat, durationBeats: 1, velocity: 100 })) }]);
    ids.push(id);
  }
  const scene = (await project(page)).active_scene_id;
  const [out, coming] = ids;
  for (const [slot, id, partner] of [['origin', out, coming], ['target', coming, out]]) {
    await plugin('setSceneData', [scene, `track:${id}:crossfade`, { groupId: out, slot, partnerDbId: partner, sourceTrackDbId: id, sourceSceneId: scene, sourceName: slot, soundLabel: slot, sliderPos: 0.5 }]);
  }
  await page.reload();
  await apiReady(page);
  await openPanel(page, 'synths');
  await expect(page.getByTestId('crossfade-slider')).toHaveCount(1);
  const tracks = async () => (await plugin<{ id: string }[]>('getPluginTracks', [])).map(({ id }) => id);
  expect(await tracks()).toEqual(ids);
  const before = await heard(page);

  await page.getByTestId('crossfade-delete-button').click();
  await expect(page.getByText('Undo brings it back.')).toBeVisible();
  await page.getByTestId('crossfade-delete-confirm-modal').getByRole('button', { name: 'Delete' }).click();
  await expect.poll(tracks).toEqual([]);
  expect(await heard(page)).toBeLessThan(-60);
  await undo(page).click();
  await expect.poll(tracks, 'both layers with one Undo').toEqual(ids);
  await expect(page.getByTestId('crossfade-slider')).toHaveCount(1);
  expect(Math.abs((await heard(page)) - before), 'as loud as before, in dB').toBeLessThan(1.5);
});
