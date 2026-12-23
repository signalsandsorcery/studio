import { test } from '../e2e-electron/fixtures/web-fixture';
import { exerciseRowFollows } from '../flows/row-follows';
import { openNewProject } from './helpers/page-host';

test('row-follows: a track row follows a change made elsewhere @web', async ({ page }) => {
  const web = await openNewProject(page, 'Follow');
  await exerciseRowFollows(page, { create: async name => (await web.plugin<{ id: string }>('createTrack', [{ name, role: 'lead' }])).id });
});
