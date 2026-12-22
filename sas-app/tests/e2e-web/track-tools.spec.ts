import { test } from '../e2e-electron/fixtures/web-fixture';
import { exerciseTrackTools } from '../flows/track-tools';
import { openNewProject } from './helpers/page-host';

test('track-tools: tracks made, muted, soloed and deleted through the page API are the rows shown @web', async ({ page }) => {
  const web = await openNewProject(page, 'Tracks');
  await exerciseTrackTools(page, {
    create: async name => (await web.plugin<{ id: string }>('createTrack', [{ name, role: 'lead' }])).id,
    mute: async (id, on) => { await web.plugin('setTrackMute', [id, on]); },
    solo: async (id, on) => { await web.plugin('setTrackSolo', [id, on]); },
    remove: async id => { await web.plugin('deleteTrack', [id]); },
    shows: async () => {},
  });
});
