import { test } from '../e2e-electron/fixtures/web-fixture';
import { apiReady } from '../flows/studio-page';
import { exerciseTrackOrder } from '../flows/track-order';
import { openNewProject } from './helpers/page-host';

test('track-order: a row dragged to the top stays there after a reload @web', async ({ page }) => {
  const web = await openNewProject(page, 'Order');
  await exerciseTrackOrder(page, {
    create: async name => (await web.plugin<{ id: string }>('createTrack', [{ name, role: 'lead' }])).id,
    reload: async () => { await page.reload(); await apiReady(page); },
  });
});
