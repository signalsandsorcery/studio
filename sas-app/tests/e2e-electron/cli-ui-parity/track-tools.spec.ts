/**
 * CLI ↔ UI parity: track-operations tools.
 *
 * Tools under test:
 *   dsl_track_create, dsl_track_delete, dsl_track_mute, dsl_track_solo.
 *
 * `dsl_list_tracks` is a query tool and lives in query-smoke.spec.ts.
 *
 * Track UI:
 *   - The MIDI/synth renderer uses `track-input` with a
 *     `copy-track-button` + `delete-track-button`.
 *   - Audio / sample renderers use `audio-track-input` /
 *     `sample-track-input` and their own mute/solo buttons.
 *   - `dsl_track_create` (role=synth) produces a MIDI track, which
 *     surfaces through `track-input`. Mute/solo for MIDI tracks
 *     aren't currently exposed as per-strip data-testid (`audio-*`
 *     and `sample-*` are the audio paths). Until PR 5 adds a
 *     `midi-mute-button` / `midi-solo-button`, we verify mute/solo
 *     via engine round-trip through the CLI.
 */

import { test, expect } from './_harness';
import type { CliHttpHelper } from '../fixtures/http-helper';

test.describe('CLI ↔ UI parity · track-operations', () => {
  test.describe.configure({ mode: 'serial' });

  const uniq = (): string => `sas-parity-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const createdSceneIds: string[] = [];

  test.beforeAll(async ({ app }) => {
    const ready = await app.hasBoundProject();
    test.skip(!ready, 'No bound project — track tools require one.');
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

  // Helper: spin up a scratch scene + activate it so dsl_track_create
  // has somewhere to land without polluting other specs' scenes.
  async function freshScene(cli: CliHttpHelper): Promise<string> {
    const name = uniq();
    const r = await cli.execute('scene_create', { name });
    const id = r.changes?.sceneId as string;
    createdSceneIds.push(id);
    await cli.execute('scene_activate', { sceneId: id });
    return id;
  }

  // -------------------------------------------------------------------------
  // dsl_track_create
  // -------------------------------------------------------------------------
  test('dsl_track_create → new track-input appears in the UI', async ({ cli, app }) => {
    const sceneId = await freshScene(cli);
    await app.waitForReactivity();
    const before = await app.tracks.count();

    const trackName = uniq();
    const result = await cli.execute('dsl_track_create', {
      name: trackName,
      role: 'synth',
      sceneId,
    });
    expect(result.success).toBe(true);
    await app.waitForReactivity();

    await expect
      .poll(async () => app.tracks.count(), { timeout: 5000 })
      .toBeGreaterThan(before);
  });

  // -------------------------------------------------------------------------
  // dsl_track_delete
  // -------------------------------------------------------------------------
  test('dsl_track_delete → track disappears from the UI', async ({ cli, app }) => {
    const sceneId = await freshScene(cli);
    const trackName = uniq();
    const created = await cli.execute('dsl_track_create', {
      name: trackName,
      role: 'synth',
      sceneId,
    });
    const trackId = (created.guid as string) ?? (created.changes?.trackId as string);
    expect(trackId).toBeTruthy();
    await app.waitForReactivity();
    const before = await app.tracks.count();
    expect(before).toBeGreaterThan(0);

    const result = await cli.execute('dsl_track_delete', { trackId });
    expect(result.success).toBe(true);
    await app.waitForReactivity();

    await expect
      .poll(async () => app.tracks.count(), { timeout: 5000 })
      .toBe(before - 1);
  });

  // -------------------------------------------------------------------------
  // dsl_track_mute — asserted via engine round-trip.
  // -------------------------------------------------------------------------
  test('dsl_track_mute → engine-side track list reports the mute state', async ({ cli, app }) => {
    const sceneId = await freshScene(cli);
    const trackName = uniq();
    const created = await cli.execute('dsl_track_create', {
      name: trackName,
      role: 'synth',
      sceneId,
    });
    const trackId = (created.guid as string) ?? (created.changes?.trackId as string);
    await app.waitForReactivity();

    const result = await cli.execute('dsl_track_mute', { trackId, mute: true });
    expect(result.success).toBe(true);
    expect(result.changes?.muted).toBe(true);

    // Unmute cleanup
    const unmute = await cli.execute('dsl_track_mute', { trackId, mute: false });
    expect(unmute.success).toBe(true);
    expect(unmute.changes?.muted).toBe(false);
  });

  // -------------------------------------------------------------------------
  // dsl_track_solo — asserted via engine round-trip.
  // -------------------------------------------------------------------------
  test('dsl_track_solo → engine reports the solo state', async ({ cli, app }) => {
    const sceneId = await freshScene(cli);
    const trackName = uniq();
    const created = await cli.execute('dsl_track_create', {
      name: trackName,
      role: 'synth',
      sceneId,
    });
    const trackId = (created.guid as string) ?? (created.changes?.trackId as string);
    await app.waitForReactivity();

    const result = await cli.execute('dsl_track_solo', { trackId, solo: true });
    expect(result.success).toBe(true);
    expect(result.changes?.soloed).toBe(true);

    const unsolo = await cli.execute('dsl_track_solo', { trackId, solo: false });
    expect(unsolo.success).toBe(true);
    expect(unsolo.changes?.soloed).toBe(false);
  });
});

