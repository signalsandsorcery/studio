import { test } from '../e2e-electron/fixtures/web-fixture';
import { exerciseTrackNotes } from '../flows/track-notes';
import { openNewProject } from './helpers/page-host';

test('midi-tools: notes written onto a track through the page API are the ones its piano roll shows, also while it is open @web', async ({ page }) => {
  const web = await openNewProject(page, 'Notes');
  await exerciseTrackNotes(page, {
    addTrack: async name => (await web.plugin<{ id: string }>('createTrack', [{ name, role: 'lead' }])).id,
    write: async (id, notes) => { await web.plugin('writeMidiClip', [id, { notes }]); },
  });
});
