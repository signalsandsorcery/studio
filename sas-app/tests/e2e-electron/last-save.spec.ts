import { mkdirSync } from 'node:fs';
import { expect, restartApp, test } from './fixtures/electron-fixture';
import { apiReady, project } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { setClosed } from './this-computer';
import { compose, PARTS, tool } from './tones';

/** Studio quits and cannot do a project's last save: nothing is lost, and the next start says so, once. */

const LINE = /closed without a last save/;

test.describe('A quit without a last save in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  test('the next start names the project once, and its last change is there when it is opened', async ({ page, electronApp }, info) => {
    const { sceneId } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    const { path } = await project(page) as unknown as { path: string };
    await tool(page, 'project_save', {});
    await tool(page, 'dsl_track_rename', { trackId: 'synth', name: 'Air' });
    let app = electronApp, window = page;
    mkdirSync(`${path}/actions`, { recursive: true });
    setClosed(path, true); // the project's folder takes no new file, as on a disk that became read-only
    try {
      ({ newApp: app, newPage: window } = await restartApp(app));
      await expect(window.getByText(LINE).first()).toBeVisible({ timeout: 20_000 });
      console.log('MEASURED', JSON.stringify(await window.getByText(LINE).allTextContents()));
      setClosed(path, false);
      await apiReady(window);
      await tool(window, 'project_open', { path });
      await tool(window, 'scene_activate', { sceneId });
      await expect.poll(async () => ((await tool(window, 'dsl_list_tracks', {})).tracks as { name: string }[]).map(({ name }) => name)).toEqual(['Air']);
      ({ newApp: app, newPage: window } = await restartApp(app));
      await apiReady(window);
      // At once and for a while: the line goes by itself, so a test that waits for it to be gone would see nothing.
      for (let i = 0; i < 20; i++) { expect(await window.getByText(LINE).count(), 'not again, after a quit that saved').toBe(0); await window.waitForTimeout(250); }
    } finally {
      setClosed(path, false);
      await app.close().catch(() => undefined);
    }
  });
});
