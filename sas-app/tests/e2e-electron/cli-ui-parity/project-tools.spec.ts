/**
 * An agent's project_delete and the project list's "Remove from list" control are two doors to one removal: the
 * project leaves the list and nothing else changes, also when it is the open project (#683, ruled 2026-12-22).
 * The steps and assertions are the shared flow (the control's door runs in ../edit-history.spec.ts); this file is the
 * agent tool's adapter.
 */
import { existsSync } from 'node:fs';
import { test, expect } from './_harness';
import { removingTheOpenProject } from '../../flows/edit-history';

test.describe('CLI ↔ UI parity · project list', () => {
  test('an agent\u2019s project_delete of the open project takes it off the list only: it stays open, on disk, and opens again', async ({ cli, page, electronApp }) => {
    await removingTheOpenProject(page, {
      removal: 'from-list',
      // A Desktop project's id is `core:` and the path of its package.
      onDisk: id => existsSync(id.replace(/^core:/, '')),
      remove: async projectId => {
        // project_delete is approval-gated. The person's "Approve" in the app's dialog is given here through the
        // approval gate's own test switch, for this one call.
        await electronApp.evaluate(() => { process.env.ERRANTRY_AUTO_CONSENT = '1'; });
        try {
          expect(await cli.execute('project_delete', { projectId }))
            .toMatchObject({ success: true, changes: { projectId, folderTouched: false, stillOpen: true } });
        } finally {
          await electronApp.evaluate(() => { delete process.env.ERRANTRY_AUTO_CONSENT; });
        }
        await expect(page.locator('h4', { hasText: /^Project removed from the list$/ }), 'the agent\u2019s removal is announced by its real name').toBeVisible();
      },
    });
  });
});
