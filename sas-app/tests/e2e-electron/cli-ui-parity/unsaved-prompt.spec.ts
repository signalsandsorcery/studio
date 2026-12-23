/**
 * The words a musician types against an agent's dsl_track_create, which makes the panel load its tracks again.
 * The steps and assertions are the shared flow; this file is Desktop's adapter.
 */
import { test, expect } from './_harness';
import { exerciseUnsavedPrompt } from '../../flows/unsaved-prompt';

test.describe('CLI ↔ UI parity · unsaved prompt', () => {
  test('the words a musician types win over a panel load and are saved', async ({ cli, page }) => {
    await exerciseUnsavedPrompt(page, {
      agentAddsTrack: async name => {
        const reply = await cli.execute('dsl_track_create', { name, role: 'lead' });
        expect(reply, reply.action).toMatchObject({ success: true });
        return String(reply.changes?.trackId);
      },
    });
  });
});
