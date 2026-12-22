import { expect, test } from './fixtures/electron-fixture';
import { existsSync } from 'node:fs';
import { editHistoryFlows, removingTheOpenProject, sceneEditsUndoAndBranch } from '../flows/edit-history';
import { isolated } from './isolated-profile';

// The same assertions as ../e2e-web/edit-history-flow.spec.ts, through the real
// preload, IPC and Core. Each flow creates its own projects in the blank profile.
type Studio = Window & { electronAPI: {
  binding: { getState(): Promise<{ boundProject?: { projectId: string } }> };
} };

test.describe('Edit history in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native CI runner required');

  test.beforeEach(async ({ page }) => {
    // Never fall back to an already-bound project.
    const bound = await page.evaluate(async () =>
      (await (window as unknown as Studio).electronAPI.binding.getState()).boundProject);
    expect(bound, 'Expected a blank test profile').toBeFalsy();
  });

  test('scene edits undo and branch without losing renamed tracks, then start a clean project', async ({ page }) => {
    await sceneEditsUndoAndBranch(page);
  });

  for (const [title, flow] of Object.entries(editHistoryFlows)) {
    test(title, async ({ page }) => {
      await flow(page);
    });
  }

  test('removing the open project takes it off the list only: it stays open, on disk, and opens again', async ({ page }) => {
    // A Desktop project's id is `core:` and the path of its package.
    await removingTheOpenProject(page, { removal: 'from-list', onDisk: id => existsSync(id.replace(/^core:/, '')) });
  });

  // Not yet on this host: "a refused track-store write keeps the current project".
  // It needs a way to make one Core package write fail. Until the native runner has
  // that, the case is reported as missing rather than passed.
  test.fixme('a refused track-store write keeps the current project, history and MIDI available for retry', () => {});
});
