/** The fader of a crossfade writes the curves of two tracks and its own place, a moment after the hand: one drag is one Undo step. */
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { apiReady, openPanel, project, standsStill } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';

interface Track { id: string; dbId?: string; sceneId: string }
type Curve = Array<{ time: number; db: number }>;
type Undo = { electronAPI: { undo: { undo(): Promise<{ success: boolean }>; redo(): Promise<{ success: boolean }>; getState?(): Promise<unknown> } } };

test('crossfade fader: one drag moves both parts and is one Undo step, also after a reload @web', async ({ page }) => {
  const { plugin } = await openNewProject(page, 'Crossfade fader');
  const parts: Track[] = [];
  for (const name of ['Leaving', 'Coming']) {
    const track = await plugin<Track>('createTrack', [{ name, role: 'lead' }]);
    await plugin('writeMidiClip', [track.id, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 }] }]);
    parts.push(track);
  }
  const scene = (await project(page)).active_scene_id;
  const [out, coming] = parts.map((track) => track.dbId ?? track.id);
  for (const [slot, id, partner] of [['origin', out, coming], ['target', coming, out]]) {
    await plugin('setSceneData', [scene, `track:${id}:crossfade`, { groupId: out, slot, partnerDbId: partner, sourceTrackDbId: id,
      sourceSceneId: scene, sourceName: slot, soundLabel: slot, sliderPos: 0.5 }]);
  }
  await plugin('setTrackVolumeAutomation', [parts[0].id, [{ time: 0, db: 0 }, { time: 8, db: -60 }]]);
  await plugin('setTrackVolumeAutomation', [parts[1].id, [{ time: 0, db: -60 }, { time: 8, db: 0 }]]);
  // A curve is written a moment before the page goes; what is read here is what a reload reads.
  const saved = () => page.evaluate(() => {
    const key = Object.keys(localStorage).find((name) => name.endsWith('sas-web-plugin-state-v1'));
    const { tracks } = JSON.parse(localStorage.getItem(key ?? '') ?? '{"tracks":[]}') as { tracks: { meta?: { volumeLane?: Curve } }[] };
    return tracks.map((track) => track.meta?.volumeLane ?? []);
  });
  await page.reload();
  await apiReady(page);
  await openPanel(page, 'synths');
  const fader = page.getByTestId('crossfade-slider');
  await expect(fader).toHaveValue('0.5');
  await page.waitForTimeout(1000); // The panel sends its curves again when it opens.
  const before = await saved();
  expect(before.map((curve) => curve.length > 1)).toEqual([true, true]);

  await standsStill(fader);
  const box = (await fader.boundingBox())!;
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width / 2, y);
  await page.mouse.down();
  // Slow enough that the panel writes in the middle of the drag too.
  for (const at of [0.6, 0.7, 0.8]) {
    await page.mouse.move(box.x + box.width * at, y, { steps: 4 });
    await page.waitForTimeout(400);
  }
  await page.mouse.up();
  await expect.poll(async () => Number(await fader.inputValue())).toBeGreaterThan(0.7);
  await page.waitForTimeout(600);
  const [place, after] = [await fader.inputValue(), await saved()];
  expect(after[0], 'the leaving part').not.toEqual(before[0]);
  expect(after[1], 'the coming part').not.toEqual(before[1]);

  const step = (way: 'undo' | 'redo') => page.evaluate((way) => (window as unknown as Undo).electronAPI.undo[way](), way);
  expect(await step('undo')).toMatchObject({ success: true });
  await expect.poll(saved, 'one Undo brings both curves back').toEqual(before);
  await expect(fader, 'and the fader').toHaveValue('0.5');
  expect(await step('redo')).toMatchObject({ success: true });
  await expect.poll(saved, 'one Redo brings the drag back').toEqual(after);
  await expect(fader).toHaveValue(place);
  await page.reload();
  await apiReady(page);
  await openPanel(page, 'synths');
  await expect(fader).toHaveValue(place);
  await page.waitForTimeout(1000);
  expect(await saved()).toEqual(after);
});
