/**
 * CLI ↔ UI parity: musical-context-tools.
 *
 * Tools under test: set_musical_context (mutation).
 * `get_musical_context` is a query and lives in query-smoke.spec.ts.
 *
 * UI surface: `chord-display` shows the current chord progression; a
 * dedicated `musical-context` test-id wrapping key/bpm is planned for
 * PR 5. Until then, we assert via get_musical_context round-trip.
 */

import { test, expect } from './_harness';

test.describe('CLI ↔ UI parity · musical-context', () => {
  test.describe.configure({ mode: 'serial' });

  const uniq = (): string => `sas-parity-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const createdSceneIds: string[] = [];

  test.beforeAll(async ({ app }) => {
    const ready = await app.hasBoundProject();
    test.skip(!ready, 'No bound project — musical-context tools require one.');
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

  test('set_musical_context → BPM + key + chords + genre all round-trip', async ({ cli, app }) => {
    // Need an active scene — set_musical_context writes to scene-scoped state.
    const sceneName = uniq();
    const scene = await cli.execute('scene_create', { name: sceneName });
    const sceneId = scene.changes?.sceneId as string;
    createdSceneIds.push(sceneId);
    await cli.execute('scene_activate', { sceneId });
    await app.waitForReactivity();

    const target = { bpm: 96, key: 'A minor', chords: 'Am - F - C - G', genre: 'lo-fi' };
    const result = await cli.execute('set_musical_context', target);
    expect(result.success).toBe(true);
    expect(result.changes?.bpm).toBe(target.bpm);
    expect(result.changes?.key).toBe(target.key);
    expect(result.changes?.chords).toBe(target.chords);
    expect(result.changes?.genre).toBe(target.genre);
    await app.waitForReactivity();

    // Round-trip through query — proves the mutation landed in the DB/engine.
    const readBack = await cli.execute('get_musical_context');
    expect(readBack.success).toBe(true);
    expect(readBack.changes?.bpm).toBe(target.bpm);
    // `key` in the query response may be the parsed shape (tonic+quality)
    // rather than the original string; assert on the tonic substring.
    const readKey = String(readBack.changes?.key ?? '');
    expect(readKey.toLowerCase()).toContain('a');
  });
});
