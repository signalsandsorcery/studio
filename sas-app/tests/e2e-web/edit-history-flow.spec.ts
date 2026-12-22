import { test } from '../e2e-electron/fixtures/web-fixture';
import {
  editHistoryFlows, refusedOpenKeepsCurrentProject, removingTheOpenProject, savedDescriptionShowsInTheInput,
  sceneEditsUndoAndBranch,
} from '../flows/edit-history';

// The assertions live in ../flows/edit-history.ts and also run in Electron
// (../e2e-electron/edit-history.spec.ts). Only host-specific setup belongs here.

test.beforeEach(async ({ page }) => {
  // The sign-up window opens over the page after a while and would take every click. Keep it away on the page
  // that is already loaded (the page reads the mark each time it draws) and on any later load.
  const mark = (): void => { (window as unknown as { __E2E_TEST_MODE__: boolean }).__E2E_TEST_MODE__ = true; };
  await page.addInitScript(mark);
  await page.evaluate(mark);
});

test('scene edits undo and branch without losing renamed tracks, then start a clean project @web', async ({ page }) => {
  await sceneEditsUndoAndBranch(page);
});

// Web only for now: Desktop carries a saved description to the input through its Core contract view. The flow is
// host-neutral, so the Electron spec can run it once someone has seen it pass there.
test('a description saved through the page API shows in the Contract input without a scene switch @web', async ({ page }) => {
  await savedDescriptionShowsInTheInput(page);
});

test.describe('Electron edit history parity', () => {
  for (const [title, flow] of Object.entries(editHistoryFlows)) {
    test(`${title} @web`, async ({ page }) => {
      await flow(page);
    });
  }

  test('deleting the open project shows the other one with its own tracks, and the deleted one cannot be opened @web', async ({ page }) => {
    await removingTheOpenProject(page, { removal: 'deletes' });
  });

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
