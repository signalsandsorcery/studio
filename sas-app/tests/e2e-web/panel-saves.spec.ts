/** What a panel changes through its host is in the saved project: every check is made again after a reload. */
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { apiReady, rows } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';

interface Track { id: string; name: string; role?: string | null; sceneId: string; altGroupId?: string | null }
interface Note { pitch: number; startBeat: number; durationBeats: number }

const melody = [{ pitch: 64, startBeat: 0, durationBeats: 1, velocity: 100 }, { pitch: 67, startBeat: 2, durationBeats: 0.5, velocity: 90 }];

test('panel saves: a copy, a name, a role and cleared notes are still there after a reload @web', async ({ page }) => {
  const { plugin } = await openNewProject(page, 'Panel tracks');
  const notes = async (id: string) => (await plugin<{ notes: Note[] }>('readMidiNotes', [id])).notes
    .map(({ pitch, startBeat, durationBeats }) => ({ pitch, startBeat, durationBeats }));
  const source = await plugin<Track>('createTrack', [{ name: 'Lead', role: 'lead' }]);
  await plugin('writeMidiClip', [source.id, { notes: melody }]);
  const copy = await plugin<Track>('duplicateTrack', [source.id]);
  expect(copy.id).not.toBe(source.id);
  const played = await notes(source.id);
  expect(played.map(note => note.pitch)).toEqual([64, 67]);

  // Each edit is to one of the two, so an edit that reaches both, or the wrong one, shows.
  await plugin('setTrackName', [copy.id, 'Low line']);
  await plugin('setTrackRole', [copy.id, 'bass']);
  await plugin('clearMidi', [source.id]);
  const saved = async () => {
    const tracks = await plugin<Track[]>('getPluginTracks', []);
    return Promise.all(tracks.map(async ({ id, name, role }) => ({ id, name, role, notes: await notes(id) })));
  };
  const expected = [
    { id: source.id, name: 'Lead', role: 'lead', notes: [] },
    { id: copy.id, name: 'Low line', role: 'bass', notes: played },
  ];
  const shown = async () => (await rows(page)).map(row => row.name);
  expect(await saved()).toEqual(expected);
  await expect.poll(shown, 'the rows show the new name').toEqual(['Lead', 'Low line']);
  await page.reload();
  await apiReady(page);
  expect(await saved()).toEqual(expected);
  await expect.poll(shown, 'and show it after the reload').toEqual(['Lead', 'Low line']);
});

test('panel saves: data for a scene, for the project and a setting are kept, and deleted data stays deleted @web', async ({ page }) => {
  const { plugin } = await openNewProject(page, 'Panel data');
  const { sceneId } = await plugin<Track>('createTrack', [{ name: 'Lead' }]);
  const value = { words: ['one', 'two'], depth: { level: 3 } };
  await plugin('setSceneData', [sceneId, 'kept', value]);
  await plugin('setSceneData', [sceneId, 'dropped', value]);
  await plugin('setProjectData', ['song-notes', value]);
  await plugin('settings.set', ['panel-size', 7]);
  await plugin('deleteSceneData', [sceneId, 'dropped']);
  const saved = async () => ({
    kept: await plugin('getSceneData', [sceneId, 'kept']),
    dropped: await plugin('getSceneData', [sceneId, 'dropped']),
    project: await plugin('getProjectData', ['song-notes']),
    setting: await plugin('settings.get', ['panel-size', null]),
  });
  const expected = { kept: value, dropped: null, project: value, setting: 7 };
  expect(await saved()).toEqual(expected);
  await page.reload();
  await apiReady(page);
  expect(await saved()).toEqual(expected);
});

test('panel saves: a track taken out of its alternatives is on its own after a reload @web', async ({ page }) => {
  const { plugin } = await openNewProject(page, 'Panel alternatives');
  const ids: string[] = [];
  for (const name of ['One', 'Two', 'Three']) ids.push((await plugin<Track>('createTrack', [{ name }])).id);
  await plugin('groupTrackAlternatives', [ids]);
  const grouped = async () => (await plugin<Track[]>('getSceneTracks', [])).map(track => !!track.altGroupId);
  expect(await grouped()).toEqual([true, true, true]);
  await plugin('removeTrackAlternative', [ids[1]]);
  expect(await grouped()).toEqual([true, false, true]);
  await page.reload();
  await apiReady(page);
  expect(await grouped()).toEqual([true, false, true]);
});
