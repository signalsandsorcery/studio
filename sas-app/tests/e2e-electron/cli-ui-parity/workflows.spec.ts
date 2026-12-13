/**
 * CLI ↔ UI parity: composite workflow tools.
 *
 * Tools under test:
 *   compose_scene — full scene + multiple tracks + MIDI per track
 *   add_instrument — single track + MIDI (rollback on MIDI failure)
 *   play_scene — gated playback (project/scene/tracks prereqs)
 *   render_to_performance — offline render + load on perf deck
 *   create_transition — bridge scene between two existing ones
 *
 * These are multi-assertion: each verifies that the composite DID
 * what it claims — scene exists, tracks present, MIDI written,
 * playback started, etc. Failures from LLM/renderer issues skip.
 */

import { test, expect } from './_harness';

test.describe('CLI ↔ UI parity · composites', () => {
  test.describe.configure({ mode: 'serial' });
  // Composites fan out into multiple tool calls — some hit the LLM.
  test.setTimeout(240000);

  const uniq = (): string => `sas-parity-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const createdSceneIds: string[] = [];

  test.beforeAll(async ({ app }) => {
    const ready = await app.hasBoundProject();
    test.skip(!ready, 'No bound project — composite workflows require one.');
  });

  test.afterAll(async ({ cli }) => {
    // Stop transport + any performance-deck playback before tearing down.
    try {
      await cli.execute('dsl_stop');
    } catch {
      /* ignore */
    }
    for (const id of createdSceneIds) {
      try {
        await cli.execute('scene_delete', { sceneId: id });
      } catch {
        /* ignore */
      }
    }
  });

  function skipIfLlmUnavailable(result: { success: boolean; error?: string; message?: string }): void {
    if (result.success) return;
    const msg = String(result.error ?? result.message ?? '');
    test.skip(
      /API key|ANTHROPIC|OPENAI|LLM|rate limit|quota/i.test(msg),
      `LLM unavailable: ${msg}`
    );
  }

  // -------------------------------------------------------------------------
  // compose_scene
  // -------------------------------------------------------------------------
  test('compose_scene → scene created with all requested tracks + MIDI', async ({ cli, app }) => {
    const sceneName = uniq();
    const result = await cli.execute('compose_scene', {
      description: 'simple lo-fi test scene',
      sceneName,
      tracks: [
        { name: uniq(), role: 'bass', prompt: 'deep slow lo-fi bass' },
        { name: uniq(), role: 'drums', prompt: 'simple four-on-the-floor' },
      ],
    });

    skipIfLlmUnavailable(result);
    expect(result.success).toBe(true);

    const trackNames = (result.changes?.trackNames as string[]) ?? [];
    expect(trackNames.length).toBe(2);
    const midiSucceeded = (result.changes?.midiSucceeded as string[]) ?? [];
    expect(midiSucceeded.length).toBeGreaterThan(0);

    await app.waitForReactivity();
    await expect(app.scenes.byName(sceneName)).toBeVisible({ timeout: 5000 });

    // Capture sceneId for teardown via scene_find_by_name.
    const lookup = await cli.execute('scene_find_by_name', { name: sceneName });
    const sceneId = lookup.changes?.sceneId as string | undefined;
    if (sceneId) createdSceneIds.push(sceneId);
  });

  // -------------------------------------------------------------------------
  // add_instrument — needs an active scene
  // -------------------------------------------------------------------------
  test('add_instrument → new track appears with generated MIDI', async ({ cli, app }) => {
    const sceneName = uniq();
    const scene = await cli.execute('scene_create', { name: sceneName });
    const sceneId = scene.changes?.sceneId as string;
    createdSceneIds.push(sceneId);
    await cli.execute('scene_activate', { sceneId });
    await app.waitForReactivity();
    const beforeTracks = await app.tracks.count();

    const trackName = uniq();
    const result = await cli.execute('add_instrument', {
      name: trackName,
      role: 'bass',
      prompt: 'simple walking bass in A minor',
      bars: 2,
    });

    skipIfLlmUnavailable(result);
    expect(result.success).toBe(true);
    expect(result.changes?.trackName).toBe(trackName);
    expect((result.changes?.notesGenerated as number) ?? 0).toBeGreaterThan(0);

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
    const sceneId = scene.changes?.sceneId as string;
    createdSceneIds.push(sceneId);
    await cli.execute('scene_activate', { sceneId });
    await cli.execute('dsl_track_create', { name: uniq(), role: 'synth', sceneId });
    await app.waitForReactivity();

    const result = await cli.execute('play_scene', { sceneName, deck: 'preview' });
    expect(result.success).toBe(true);
    expect(result.changes?.playing).toBe(true);
    await app.waitForReactivity();
    await expect(app.transport.playButton()).toBeVisible({ timeout: 5000 });

    // Clean up so subsequent tests don't inherit a playing deck.
    await cli.execute('dsl_stop');
  });

  // -------------------------------------------------------------------------
  // render_to_performance
  // -------------------------------------------------------------------------
  test('render_to_performance → scene loads on perf deck with a render path', async ({ cli, app }) => {
    const sceneName = uniq();
    const scene = await cli.execute('scene_create', { name: sceneName });
    const sceneId = scene.changes?.sceneId as string;
    createdSceneIds.push(sceneId);
    await cli.execute('scene_activate', { sceneId });
    await cli.execute('dsl_track_create', { name: uniq(), role: 'synth', sceneId });
    await app.waitForReactivity();

    const result = await cli.execute('render_to_performance', { sceneName, loopBars: 4 });

    if (!result.success) {
      const msg = String(result.error ?? result.message ?? '');
      test.skip(
        /render failure|Surge XT|no-such-plugin|plugin missing/i.test(msg),
        `Renderer unavailable: ${msg}`
      );
      expect(result.success, `render_to_performance failed: ${msg}`).toBe(true);
    }

    expect(result.changes?.playing).toBe(true);
    const renderPath = String(result.changes?.renderPath ?? '');
    expect(renderPath).toMatch(/\.wav$/);

    // Stop perf deck before teardown.
    await cli.execute('dsl_stop');
  });

  // -------------------------------------------------------------------------
  // create_transition
  // -------------------------------------------------------------------------
  test('create_transition → transition scene is created between two source scenes', async ({ cli, app }) => {
    const fromName = uniq();
    const toName = uniq();
    const from = await cli.execute('scene_create', { name: fromName });
    const to = await cli.execute('scene_create', { name: toName });
    const fromId = from.changes?.sceneId as string;
    const toId = to.changes?.sceneId as string;
    createdSceneIds.push(fromId, toId);

    await cli.execute('scene_activate', { sceneId: fromId });
    // Source scene must contain tracks.
    await cli.execute('dsl_track_create', { name: uniq(), role: 'synth', sceneId: fromId });
    await app.waitForReactivity();

    const result = await cli.execute('create_transition', {
      fromScene: fromName,
      toScene: toName,
      bars: 2,
    });

    if (!result.success) {
      const msg = String(result.error ?? result.message ?? '');
      test.skip(
        /API key|ANTHROPIC|OPENAI|LLM|rate limit|quota/i.test(msg),
        `LLM unavailable: ${msg}`
      );
      expect(result.success, `create_transition failed: ${msg}`).toBe(true);
    }

    expect(result.changes?.fromScene).toBeTruthy();
    expect(result.changes?.toScene).toBeTruthy();
    const transitionId = result.changes?.transitionId as string | undefined;
    expect(transitionId).toBeTruthy();
    expect((result.changes?.trackCount as number) ?? 0).toBeGreaterThan(0);
  });
});
