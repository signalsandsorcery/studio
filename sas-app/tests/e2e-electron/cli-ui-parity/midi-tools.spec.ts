/**
 * CLI ↔ UI parity: generation-midi-tools.
 *
 * Tools under test:
 *   dsl_generate_midi — AI-generated melodic MIDI onto an existing track
 *   dsl_generate_drums — AI-generated drum MIDI with drum-kit quantization
 *
 * These tools hit an LLM. They're long-running (tens of seconds) and
 * fail when API keys aren't configured. The test asserts the API
 * contract (success + non-empty `notes_generated`) and skips if the
 * tool reports a missing-LLM error.
 */

import { test, expect } from './_harness';
import { SIGNED_OUT } from '../fixtures/http-helper';

test.describe('CLI ↔ UI parity · midi-generation', () => {
  test.describe.configure({ mode: 'default' });
  // These are AI calls — give them room.
  test.setTimeout(180000);

  const uniq = (): string => `sas-parity-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  test('dsl_generate_midi → notes are written to the target track', async ({ cli, app }) => {
    const sceneName = uniq();
    const scene = await cli.execute('scene_create', { name: sceneName });
    expect(scene).toMatchObject({ success: true });
    const sceneId = scene.changes?.sceneId as string;
    expect(await cli.execute('scene_activate', { sceneId })).toMatchObject({ success: true });

    const trackName = uniq();
    await cli.execute('dsl_track_create', { name: trackName, role: 'bass', sceneId });
    await app.waitForReactivity();

    const result = await cli.execute('dsl_generate_midi', {
      track: trackName,
      description: 'simple walking bassline in A minor, quarter notes',
      bars: 2,
      key: 'A',
      mode: 'minor',
    });

    const job = await cli.finish(result);
    test.skip(SIGNED_OUT.test(job.error ?? ''), 'No account is signed in, so no notes are generated.');
    expect(job.status, job.error).toBe('completed');
    expect(job.result?.changes?.notes_generated).toBeGreaterThan(0);
  });

  test('dsl_generate_drums → drum notes are written to the target track', async ({ cli, app }) => {
    const sceneName = uniq();
    const scene = await cli.execute('scene_create', { name: sceneName });
    expect(scene).toMatchObject({ success: true });
    const sceneId = scene.changes?.sceneId as string;
    expect(await cli.execute('scene_activate', { sceneId })).toMatchObject({ success: true });

    const trackName = uniq();
    await cli.execute('dsl_track_create', { name: trackName, role: 'drums', sceneId });
    await app.waitForReactivity();

    const result = await cli.execute('dsl_generate_drums', {
      track: trackName,
      style: 'simple four-on-the-floor, 90 bpm',
      bars: 2,
    });

    const job = await cli.finish(result);
    test.skip(SIGNED_OUT.test(job.error ?? ''), 'No account is signed in, so no notes are generated.');
    expect(job.status, job.error).toBe('completed');
    expect(job.result?.changes?.notes_generated).toBeGreaterThan(0);
  });
});
