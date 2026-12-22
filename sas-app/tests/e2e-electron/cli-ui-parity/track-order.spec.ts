/**
 * Dragging a track row, on Desktop. The steps and assertions are the shared flow; this file is Desktop's adapter.
 */
import { test, expect } from './_harness';
import { apiReady } from '../../flows/studio-page';
import { exerciseTrackOrder } from '../../flows/track-order';

test.describe('CLI ↔ UI parity · track order', () => {
  test('a row dragged to the top stays there after a reload', async ({ cli, page }) => {
    await exerciseTrackOrder(page, {
      create: async name => {
        const reply = await cli.execute('dsl_track_create', { name, role: 'lead' });
        expect(reply, reply.action).toMatchObject({ success: true });
        return String(reply.changes?.trackId);
      },
      reload: async () => { await page.reload(); await apiReady(page); },
    });
  });
});
