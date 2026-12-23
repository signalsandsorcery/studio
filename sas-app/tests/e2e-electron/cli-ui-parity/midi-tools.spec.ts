/**
 * The agent tools that write a track's notes, against the track's piano roll on screen. The steps and assertions of
 * the first case are the shared flow; this file is Desktop's adapter.
 *
 * `dsl_generate_midi` and `dsl_generate_drums` ask the account's model for the notes. With no account signed in (as
 * in the lab and CI) the job must end failed, say so, and leave the track without notes: that is the second case.
 * With an account they write notes, which this file does not check.
 */
import { test, expect } from './_harness';
import { SIGNED_OUT, type ToolResult } from '../fixtures/http-helper';
import { exerciseTrackNotes } from '../../flows/track-notes';

const done = (reply: ToolResult): ToolResult => {
  expect(reply, reply.action).toMatchObject({ success: true });
  return reply;
};

test.describe('CLI ↔ UI parity · midi-generation', () => {
  test('notes an agent writes onto a track are the ones its piano roll shows, also while it is open', async ({ cli, page }) => {
    await exerciseTrackNotes(page, {
      addTrack: async name => String(done(await cli.execute('dsl_track_create', { name, role: 'lead' })).changes?.trackId),
      write: async (track, notes) => {
        expect(done(await cli.execute('midi_write_notes', { track, notes })).changes).toMatchObject({ notesWritten: notes.length });
      },
    });
  });

  for (const [tool, role, ask] of [
    ['dsl_generate_midi', 'bass', { description: 'simple walking bassline in A minor, quarter notes', bars: 2, key: 'A', mode: 'minor' }],
    ['dsl_generate_drums', 'drums', { style: 'simple four-on-the-floor, 90 bpm', bars: 2 }],
  ] as const) {
    test(`${tool} with no account signed in fails, says so and leaves the track without notes`, async ({ cli }) => {
      test.setTimeout(180000);
      const track = String(done(await cli.execute('dsl_track_create', { name: 'Part', role })).changes?.trackId);
      const job = await cli.finish(await cli.execute(tool, { track, ...ask }));
      test.skip(job.status === 'completed', 'An account is signed in: the notes were generated, which this case does not check.');
      expect(job.status, JSON.stringify(job)).toBe('failed');
      expect(job.error ?? '', 'the job says that no account is signed in').toMatch(SIGNED_OUT);
      expect(done(await cli.execute('midi_read_notes', { track })).changes, 'no notes were written').toMatchObject({ clips: [] });
    });
  }
});
