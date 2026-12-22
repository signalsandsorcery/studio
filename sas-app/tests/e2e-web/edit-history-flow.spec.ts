import { test } from '../e2e-electron/fixtures/web-fixture';
import { editHistoryFlows, refusedOpenKeepsCurrentProject, sceneEditsUndoAndBranch } from '../flows/edit-history';

// The assertions live in ../flows/edit-history.ts and also run in Electron
// (../e2e-electron/edit-history.spec.ts). Only host-specific setup belongs here.

test('scene edits undo and branch without losing renamed tracks, then start a clean project @web', async ({ page }) => {
  await sceneEditsUndoAndBranch(page);
});

test.describe('Electron edit history parity', () => {
  for (const [title, flow] of Object.entries(editHistoryFlows)) {
    test(`${title} @web`, async ({ page }) => {
      await flow(page);
    });
  }

  test('a refused track-store write keeps the current project, history and MIDI available for retry @web', async ({ page }) => {
    // Browser storage is the Web host's track store. Fail its next write once.
    await refusedOpenKeepsCurrentProject(page, page => page.evaluate(() => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value): void {
        if (key.endsWith('sas-web-plugin-state-v1')) {
          Storage.prototype.setItem = write;
          throw new DOMException('Synthetic write failure', 'QuotaExceededError');
        }
        write.call(this, key, value);
      };
    }));
  });
});
