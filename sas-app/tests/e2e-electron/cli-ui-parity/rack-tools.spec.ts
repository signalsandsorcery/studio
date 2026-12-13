/**
 * CLI ↔ UI parity: rack-operations tools.
 *
 * Tools under test:
 *   rack_set_instrument — loads a synth onto a track
 *   rack_apply_random_fx — shuffles all 5 FX slots
 *
 * `CheckSurgeXTLoadable` is a query and lives in query-smoke.spec.ts.
 *
 * Both tools depend on Surge XT + SAS_Preset_Map being installed. If
 * the probe reports Surge XT unloadable, the whole describe block
 * skips — this is an environment-dependent surface, not a test bug.
 */

import { test, expect } from './_harness';

test.describe('CLI ↔ UI parity · rack-operations', () => {
  test.describe.configure({ mode: 'serial' });

  const uniq = (): string => `sas-parity-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const createdSceneIds: string[] = [];

  test.beforeAll(async ({ cli, app }) => {
    const ready = await app.hasBoundProject();
    test.skip(!ready, 'No bound project — rack tools require one.');

    const probe = await cli.execute('CheckSurgeXTLoadable');
    const loadable = probe.changes?.loadable === true;
    test.skip(!loadable, 'Surge XT not loadable in this environment — rack tools require it.');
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

  test('rack_set_instrument → API reports the plugin loaded', async ({ cli, app }) => {
    const sceneName = uniq();
    const scene = await cli.execute('scene_create', { name: sceneName });
    const sceneId = scene.changes?.sceneId as string;
    createdSceneIds.push(sceneId);
    await cli.execute('scene_activate', { sceneId });

    const track = await cli.execute('dsl_track_create', {
      name: uniq(),
      role: 'synth',
      sceneId,
    });
    const trackGuid = (track.guid as string) ?? (track.changes?.trackId as string);
    expect(trackGuid).toBeTruthy();
    await app.waitForReactivity();

    const result = await cli.execute('rack_set_instrument', {
      trackGuid,
      // rack_set_instrument accepts either a real path OR the string 'Surge XT'
      // — it always ends up loading Surge XT today.
      presetPath: 'Surge XT',
    });
    expect(result.success).toBe(true);
    expect(result.changes?.trackId).toBe(trackGuid);
  });

  test('rack_apply_random_fx → API returns a loaded-count summary', async ({ cli, app }) => {
    const sceneName = uniq();
    const scene = await cli.execute('scene_create', { name: sceneName });
    const sceneId = scene.changes?.sceneId as string;
    createdSceneIds.push(sceneId);
    await cli.execute('scene_activate', { sceneId });

    const track = await cli.execute('dsl_track_create', {
      name: uniq(),
      role: 'synth',
      sceneId,
    });
    const trackGuid = (track.guid as string) ?? (track.changes?.trackId as string);
    await app.waitForReactivity();

    const result = await cli.execute('rack_apply_random_fx', { trackGuid });
    expect(result.success).toBe(true);
    // `fxCount` is the number of the 5 slots that resolved to a real preset.
    // On a machine without SAS_Preset_Map installed this is legitimately 0;
    // we only assert the API contract, not a non-empty count.
    expect(typeof result.changes?.fxCount).toBe('number');
  });
});
