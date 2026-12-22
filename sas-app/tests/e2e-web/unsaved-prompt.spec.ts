import { test } from '../e2e-electron/fixtures/web-fixture';
import { exerciseUnsavedPrompt } from '../flows/unsaved-prompt';
import { openNewProject } from './helpers/page-host';

test('unsaved-prompt: the words a musician types win over a panel load and are saved @web', async ({ page }) => {
  const web = await openNewProject(page, 'Unsaved prompt');
  await exerciseUnsavedPrompt(page, {
    agentAddsTrack: async name => (await web.plugin<{ id: string }>('createTrack', [{ name, role: 'lead' }])).id,
  });
});
