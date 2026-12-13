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

test.describe('CLI ↔ UI parity · midi-generation', () => {
  test.describe.configure({ mode: 'serial' });
  // These are AI calls — give them room.
  test.setTimeout(180000);

  const uniq = (): string => `sas-parity-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const createdSceneIds: string[] = [];

  test.beforeAll(async ({ app }) => {
    const ready = await app.hasBoundProject();
    test.skip(!ready, 'No bound project — MIDI generation requires one.');
  });

  test.afterAll(async ({ cli }) => {
    for (const id of createdSceneIds) {
      try {
        await cli.execute('scene_delete', { sceneId: id });
      } catch {
        /* ignore */
      }
    }
  });

  test('dsl_generate_midi → notes are written to the target track', async ({ cli, app }) => {
    const sceneName = uniq();
    const scene = await cli.execute('scene_create', { name: sceneName });
    const sceneId = scene.changes?.sceneId as string;
    createdSceneIds.push(sceneId);
    await cli.execute('scene_activate', { sceneId });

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

    if (!result.success) {
      const msg = String(result.error ?? result.message ?? '');
      test.skip(
        /API key|ANTHROPIC|OPENAI|LLM|rate limit|quota/i.test(msg),
        `LLM unavailable: ${msg}`
      );
      // If not an LLM-config issue, treat as a real failure.
      expect(result.success, `dsl_generate_midi failed: ${msg}`).toBe(true);
    }

    expect(result.changes?.notes_generated).toBeGreaterThan(0);
  });

  test('dsl_generate_drums → drum notes are written to the target track', async ({ cli, app }) => {
    const sceneName = uniq();
    const scene = await cli.execute('scene_create', { name: sceneName });
    const sceneId = scene.changes?.sceneId as string;
    createdSceneIds.push(sceneId);
    await cli.execute('scene_activate', { sceneId });

    const trackName = uniq();
    await cli.execute('dsl_track_create', { name: trackName, role: 'drums', sceneId });
    await app.waitForReactivity();

    const result = await cli.execute('dsl_generate_drums', {
      track: trackName,
      style: 'simple four-on-the-floor, 90 bpm',
      bars: 2,
    });

    if (!result.success) {
      const msg = String(result.error ?? result.message ?? '');
      test.skip(
        /API key|ANTHROPIC|OPENAI|LLM|rate limit|quota/i.test(msg),
        `LLM unavailable: ${msg}`
      );
      expect(result.success, `dsl_generate_drums failed: ${msg}`).toBe(true);
    }

    expect(result.changes?.notes_generated).toBeGreaterThan(0);
  });
});
