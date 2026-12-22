/**
 * CLI ↔ UI parity: composite workflow tools.
 *
 * Tools under test:
 *   compose_scene — full scene + multiple tracks + MIDI per track
 *   add_instrument — single track + MIDI (rollback on MIDI failure)
 *   play_scene — gated playback (project/scene/tracks prereqs)
 *
 * These are multi-assertion: each verifies that the composite DID
 * what it claims — scene exists, tracks present, MIDI written,
 * playback started, etc. The two AI tools start a job; with no account
 * signed in the job must say so, and the notes themselves are not checked.
 * Transitions: transition-scene.spec.ts.
 */

import { test, expect } from './_harness';
import { SIGNED_OUT } from '../fixtures/http-helper';

test.describe('CLI ↔ UI parity · composites', () => {
  test.describe.configure({ mode: 'default' });
  // Composites fan out into multiple tool calls — some hit the LLM.
  test.setTimeout(240000);

  const uniq = (): string => `sas-parity-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  // -------------------------------------------------------------------------
  // compose_scene
  // -------------------------------------------------------------------------
  test('compose_scene → the scene and all requested tracks appear, with MIDI when an account is signed in', async ({ cli, app }) => {
    const sceneName = uniq();
    const result = await cli.execute('compose_scene', {
      description: 'simple lo-fi test scene',
      sceneName,
      tracks: [
        { name: uniq(), role: 'bass', prompt: 'deep slow lo-fi bass' },
        { name: uniq(), role: 'drums', prompt: 'simple four-on-the-floor' },
      ],
    });

    const job = await cli.finish(result);
    expect((job.result?.changes?.trackNames as string[]).length).toBe(2);

    await app.waitForReactivity();
    await expect(app.scenes.byName(sceneName)).toBeVisible({ timeout: 5000 });

    const failed = (job.result?.changes?.midiFailed as Array<{ error: string }>) ?? [];
    if (failed.length > 0 && failed.every((f) => SIGNED_OUT.test(f.error))) {
      // No account: the scene and its empty tracks stay, and the job says why.
      expect(job.status).toBe('failed');
      expect(job.result?.changes?.resourcesRetained).toBe(true);
      return;
    }
    expect(job.status, job.error).toBe('completed');
    expect((job.result?.changes?.midiSucceeded as string[]).length).toBeGreaterThan(0);
  });

  // -------------------------------------------------------------------------
  // add_instrument — needs an active scene
  // -------------------------------------------------------------------------
  test('add_instrument → a new track with generated MIDI, or no track at all when no account is signed in', async ({ cli, app }) => {
    const sceneName = uniq();
    const scene = await cli.execute('scene_create', { name: sceneName });
    expect(scene).toMatchObject({ success: true });
    const sceneId = scene.changes?.sceneId as string;
    expect(await cli.execute('scene_activate', { sceneId })).toMatchObject({ success: true });
    await app.waitForReactivity();
    const beforeTracks = await app.tracks.count();

    const trackName = uniq();
    const result = await cli.execute('add_instrument', {
      name: trackName,
      role: 'bass',
      prompt: 'simple walking bass in A minor',
      bars: 2,
    });

    const job = await cli.finish(result);
    if (SIGNED_OUT.test(job.error ?? '')) {
      // No account: nothing half-made may stay behind.
      expect(job.status).toBe('failed');
      await app.waitForReactivity();
      expect(await app.tracks.count()).toBe(beforeTracks);
      return;
    }
    expect(job.status, job.error).toBe('completed');
    expect(job.result?.changes?.trackName).toBe(trackName);
    expect((job.result?.changes?.notesGenerated as number) ?? 0).toBeGreaterThan(0);

    await app.waitForReactivity();
    await expect
      .poll(async () => app.tracks.count(), { timeout: 5000 })
      .toBeGreaterThan(beforeTracks);
  });

  // -------------------------------------------------------------------------
  // play_scene
  // -------------------------------------------------------------------------
  test('play_scene → transport starts on the preview deck', async ({ cli, app }) => {
    const sceneName = uniq();
    const scene = await cli.execute('scene_create', { name: sceneName });
    expect(scene).toMatchObject({ success: true });
    const sceneId = scene.changes?.sceneId as string;
    expect(await cli.execute('scene_activate', { sceneId })).toMatchObject({ success: true });
    await cli.execute('dsl_track_create', { name: uniq(), role: 'lead', sceneId });
    await app.waitForReactivity();

    const result = await cli.execute('play_scene', { sceneName, deck: 'preview' });
    expect(result.success).toBe(true);
    expect(result.changes?.playing).toBe(true);
    await app.waitForReactivity();
    await expect(app.transport.playButton()).toBeVisible({ timeout: 5000 });

    // Clean up so subsequent tests don't inherit a playing deck.
    await cli.execute('dsl_stop');
  });
});
