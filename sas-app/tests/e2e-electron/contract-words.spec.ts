import type { ElectronApplication, Page } from '@playwright/test';
import { expect, restartApp, test } from './fixtures/electron-fixture';
import { apiReady, project } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { compose, tool } from './tones';

/** Words typed in the Contract field and not sent outlive an app that is ended by force. The answer to words that are sent is a stand-in: a test has no AI. */

const field = (page: Page) => page.getByTestId('contract-description-input');

/** The app is gone without a word, as in a crash or a power cut, and is started again on the same profile, with the song open. */
async function endedByForce(app: ElectronApplication, path: string, sceneId: string): Promise<{ app: ElectronApplication; page: Page }> {
  const gone = new Promise(resolve => app.process().once('exit', resolve));
  app.process().kill('SIGKILL');
  await gone;
  const { newApp, newPage } = await restartApp(app);
  await apiReady(newPage);
  await tool(newPage, 'project_open', { path });
  await expect.poll(async () => (await project(newPage).catch(() => null) as { path?: string } | null)?.path).toBe(path);
  await tool(newPage, 'scene_activate', { sceneId });
  return { app: newApp, page: newPage };
}

test.describe('The Contract field in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  test('words typed and not sent are back after the app was ended by force, and sent words are not', async ({ page, electronApp }, info) => {
    const { sceneId } = await compose(page, name => info.outputPath(name), []);
    const { path } = await project(page) as unknown as { path: string };
    let app = electronApp, window = page;
    try {
      await expect(field(window)).toBeEnabled();
      // With pauses, as one types: the browser by itself writes to the disk only every few seconds.
      for (const words of ['slow', ' and blue', ', with', ' a cello']) {
        await field(window).pressSequentially(words);
        await window.waitForTimeout(900);
      }
      ({ app, page: window } = await endedByForce(app, path, sceneId));
      await expect(field(window)).toHaveValue('slow and blue, with a cello');

      // Sent this time: the field shows what the scene now is, and the words are no longer kept beside it.
      await app.evaluate(({ ipcMain }) => {
        ipcMain.removeHandler('contract-prompt:generate');
        ipcMain.handle('contract-prompt:generate', () => ({ success: true, usedDefaults: false, parameters: { bpm: 92, key: 'A', mode: 'minor', genre: 'jazz' }, chords: ['A:min', 'D:min'] }));
      });
      await expect(field(window), 'its section opens with the song').toBeVisible();
      await field(window).press('Enter');
      await expect.poll(() => window.evaluate(() => localStorage.getItem('sas-contract-draft'))).toBeNull();
      await window.evaluate(id => (window as unknown as { electronAPI: { projectBinding: { saveSceneContractPrompt(id: string, words: string): Promise<unknown> } } }).electronAPI.projectBinding.saveSceneContractPrompt(id, 'bright and quick'), sceneId);
      await expect(field(window)).toHaveValue('bright and quick');
      await window.waitForTimeout(7000); // that the words are over reaches the disk with the browser's own next write
      ({ app, page: window } = await endedByForce(app, path, sceneId));
      await expect(field(window), 'the scene as it is, not the words sent before').toHaveValue('bright and quick');
    } finally {
      await app.close().catch(() => undefined);
    }
  });
});
