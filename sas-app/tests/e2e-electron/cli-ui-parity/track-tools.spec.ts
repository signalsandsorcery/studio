/**
 * Agent tools dsl_track_create, dsl_track_mute, dsl_track_solo and dsl_track_delete against the rows on screen.
 * The steps and assertions are the shared flow; this file is Desktop's adapter. `dsl_list_tracks` is a query tool
 * and lives in query-smoke.spec.ts.
 */
import { test, expect } from './_harness';
import type { ToolResult } from '../fixtures/http-helper';
import { exerciseTrackTools } from '../../flows/track-tools';

const done = (reply: ToolResult): ToolResult => {
  expect(reply, reply.action).toMatchObject({ success: true });
  return reply;
};

test.describe('CLI ↔ UI parity · track-operations', () => {
  test('tracks an agent creates, mutes, solos and deletes are the rows shown', async ({ cli, page }) => {
    await exerciseTrackTools(page, {
      create: async name => String(done(await cli.execute('dsl_track_create', { name, role: 'lead' })).changes?.trackId),
      mute: async (id, on) => { expect(done(await cli.execute('dsl_track_mute', { trackId: id, mute: on })).changes?.muted).toBe(on); },
      solo: async (id, on) => { expect(done(await cli.execute('dsl_track_solo', { trackId: id, solo: on })).changes?.soloed).toBe(on); },
      remove: async id => { done(await cli.execute('dsl_track_delete', { trackId: id })); },
      // The agent's events reach the page by themselves.
      shows: async () => {},
    });
  });
});
