/**
 * The agent tool set_musical_context against the Contract section on screen: tempo, key, chords and genre, and the
 * lock once the scene has a track. The steps and assertions are the shared flow; this file is Desktop's adapter.
 * `get_musical_context` is a query tool and lives in query-smoke.spec.ts.
 */
import { test, expect } from './_harness';
import type { ToolResult } from '../fixtures/http-helper';
import { exerciseMusicalContext } from '../../flows/musical-context';

const done = (reply: ToolResult): ToolResult => {
  expect(reply, reply.action).toMatchObject({ success: true });
  return reply;
};

/** 'A:min' as the tool writes a chord: 'Am'. */
const symbol = (chord: string): string => chord.replace(':min', 'm').replace(':maj', '');

test.describe('CLI ↔ UI parity · musical-context', () => {
  test('a tempo, key, chords and genre an agent sets are what the Contract section shows; a track locks the key', async ({ cli, page }) => {
    await exerciseMusicalContext(page, {
      setContext: async ({ bpm, key, chords, genre }) => {
        const asked = { bpm, key: `${key.tonic} ${key.mode}`, chords: chords.map(symbol).join(' - '), genre };
        expect(done(await cli.execute('set_musical_context', asked)).changes).toMatchObject(asked);
      },
      addTrack: async name => { done(await cli.execute('dsl_track_create', { name, role: 'lead' })); },
    });
  });
});
