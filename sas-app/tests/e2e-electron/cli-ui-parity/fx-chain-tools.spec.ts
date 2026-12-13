/**
 * CLI ↔ UI parity: fx-chain-tools.
 *
 * Tools under test: dsl_load_fx_chain (mutation).
 * `dsl_get_random_fx_chain` and `dsl_get_preset_categories` are
 * queries and live in query-smoke.spec.ts.
 *
 * Test strategy:
 *   1. Ask `dsl_get_preset_categories` for the first available
 *      category directory.
 *   2. Ask `dsl_get_random_fx_chain` for a preset path inside it.
 *   3. Load that preset onto a fresh track via `dsl_load_fx_chain`.
 *   4. Assert the API returns success.
 *
 * If the preset map isn't installed on this machine the whole
 * describe skips — this is an environment-dependent tool.
 */

import { test, expect } from './_harness';

test.describe('CLI ↔ UI parity · fx-chain', () => {
  test.describe.configure({ mode: 'serial' });

  const uniq = (): string => `sas-parity-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const createdSceneIds: string[] = [];

  test.beforeAll(async ({ app }) => {
    const ready = await app.hasBoundProject();
    test.skip(!ready, 'No bound project — FX chain tools require one.');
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

  test('dsl_load_fx_chain → preset loads successfully on a track', async ({ cli, app }) => {
    const categories = await cli.execute('dsl_get_preset_categories');
    const categoryList = (categories.changes?.categories as Array<{ path: string }>) ?? [];
    test.skip(
      categoryList.length === 0,
      'SAS_Preset_Map not installed — cannot exercise dsl_load_fx_chain.'
    );

    const categoryPath = categoryList[0].path;
    const random = await cli.execute('dsl_get_random_fx_chain', { categoryPath });
    test.skip(!random.success, `No RfxChain files in ${categoryPath}`);
    const presetPath = random.changes?.filePath as string;
    expect(presetPath).toBeTruthy();

    // Fresh scene + track to receive the chain
    const sceneName = uniq();
    const scene = await cli.execute('scene_create', { name: sceneName });
    const sceneId = scene.changes?.sceneId as string;
    createdSceneIds.push(sceneId);
    await cli.execute('scene_activate', { sceneId });

    const trackName = uniq();
    const trackResult = await cli.execute('dsl_track_create', {
      name: trackName,
      role: 'synth',
      sceneId,
    });
    expect(trackResult.success).toBe(true);
    await app.waitForReactivity();

    const result = await cli.execute('dsl_load_fx_chain', {
      track: trackName,
      chainPath: presetPath,
    });
    expect(result.success).toBe(true);
    expect(result.changes?.track).toBe(trackName);
  });
});
