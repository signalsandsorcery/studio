/**
 * A track row follows a change made elsewhere, on Desktop. The steps and assertions are the shared flow.
 */
import { test, expect } from './_harness';
import { exerciseRowFollows } from '../../flows/row-follows';

test.describe('CLI ↔ UI parity · track row', () => {
  test('a track row follows a change made elsewhere', async ({ cli, page }) => {
    await exerciseRowFollows(page, {
      create: async name => {
        const reply = await cli.execute('dsl_track_create', { name, role: 'lead' });
        expect(reply, reply.action).toMatchObject({ success: true });
        return String(reply.changes?.trackId);
      },
    });
  });
});
