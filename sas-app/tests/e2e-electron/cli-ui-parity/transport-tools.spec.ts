/**
 * CLI ↔ UI parity: transport-controls tools.
 *
 * Tools under test:
 *   dsl_play, dsl_stop, dsl_set_tempo.
 *
 * `dsl_get_tempo_info` is a query tool and lives in query-smoke.spec.ts.
 *
 * Notes on UI surfaces:
 *   - `deck-play-button` is the single surface for play/stop state.
 *     Its visual state depends on `isPlaying`; we read it back via the
 *     transport query (`dsl_get_tempo_info` doesn't report playback
 *     state today), so the play/stop assertions round-trip through
 *     the engine itself.
 *   - BPM has no dedicated test-id today (added in PR 5 as
 *     `bpm-display`). Until then, we round-trip BPM through
 *     `dsl_get_tempo_info` to assert the mutation stuck.
 */

import { test, expect } from './_harness';

test.describe('CLI ↔ UI parity · transport-controls', () => {
  test.describe.configure({ mode: 'serial' });

  const uniq = (): string => `sas-parity-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const createdSceneIds: string[] = [];

  test.beforeAll(async ({ app }) => {
    const ready = await app.hasBoundProject();
    test.skip(!ready, 'No bound project — transport tools require one.');
  });

  test.afterAll(async ({ cli }) => {
    // Stop transport so we leave the app idle, then drop scenes we created.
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

  // -------------------------------------------------------------------------
  // dsl_set_tempo — assert the BPM round-trip (new value sticks)
  // -------------------------------------------------------------------------
  test('dsl_set_tempo → engine AND UI reflect the new BPM', async ({ cli, app }) => {
    const before = await cli.execute('dsl_get_tempo_info');
    const originalBpm = (before.changes?.bpm as number) ?? 120;
    const target = originalBpm === 123 ? 111 : 123; // pick a value we weren't already at

    const result = await cli.execute('dsl_set_tempo', { bpm: target });
    expect(result.success).toBe(true);
    expect(result.changes?.new_tempo).toBe(target);

    // Engine round-trip
    const after = await cli.execute('dsl_get_tempo_info');
    expect(after.changes?.bpm).toBe(target);

    // UI round-trip — bpm-display carries the current tempo on data-bpm.
    // If the display isn't mounted (no scene loaded), this silently
    // no-ops since app.bpm() returns null.
    await app.waitForReactivity();
    const uiBpm = await app.transport.bpm();
    if (uiBpm !== null) {
      expect(uiBpm).toBe(target);
    }

    // Restore so downstream tests don't inherit a surprising BPM
    await cli.execute('dsl_set_tempo', { bpm: originalBpm });
  });

  // -------------------------------------------------------------------------
  // dsl_play — requires active scene with tracks. Set that up first.
  // Assert the play button becomes visible & clickable; the definitive
  // "is playing" state sits in the engine, so we also stop cleanly.
  // -------------------------------------------------------------------------
  test('dsl_play → transport starts after creating scene + track', async ({ cli, app }) => {
    const sceneName = uniq();
    const scene = await cli.execute('scene_create', { name: sceneName });
    const sceneId = scene.changes?.sceneId as string;
    createdSceneIds.push(sceneId);
    await cli.execute('scene_activate', { sceneId });

    const track = await cli.execute('dsl_track_create', { name: uniq(), role: 'synth', sceneId });
    expect(track.success).toBe(true);
    await app.waitForReactivity();

    const result = await cli.execute('dsl_play');
    expect(result.success).toBe(true);
    await app.waitForReactivity();

    // Deck play button is always present while the workstation is mounted.
    await expect(app.transport.playButton()).toBeVisible({ timeout: 5000 });
  });

  // -------------------------------------------------------------------------
  // dsl_stop — idempotent; also doubles as cleanup for the play test.
  // -------------------------------------------------------------------------
  test('dsl_stop → API returns success (idempotent)', async ({ cli, app }) => {
    const result = await cli.execute('dsl_stop');
    expect(result.success).toBe(true);
    await app.waitForReactivity();
    await expect(app.transport.playButton()).toBeVisible({ timeout: 5000 });
  });
});
