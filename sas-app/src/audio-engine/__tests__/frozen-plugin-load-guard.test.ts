/**
 * S-037 (Steve, D-025): "Any plugin loaded onto a frozen track by any path is
 * setPluginEnabled(false)."
 *
 * The engine inserts every new plugin ENABLED and knows nothing about
 * freezes. EngineClient therefore runs the installed post-load guard after
 * each successful plugin.load / plugin.loadBuiltIn; the app's guard
 * (frozen-plugin-load-guard.ts) disables the new plugin when the track has
 * an ACTIVE freeze in the bound project.
 *
 * Real EngineClient with its RPC transport stubbed (no socket), real
 * in-memory SQLite for the freeze row.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';
import type { BridgeResult } from '../bridge-interface';

let testDb: Database.Database;
let currentProjectId: string | null = null;

jest.mock('../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => (currentProjectId ? { id: currentProjectId } : null) },
}));
jest.mock('electron', () => ({ safeStorage: { isEncryptionAvailable: jest.fn().mockReturnValue(false) } }));

import { EngineClient } from '../engine-client';
import { setPluginLoadGuard, runPluginLoadGuard } from '../plugin-load-guard';
import { disablePluginIfTrackFrozen } from '../../main/services/frozen-plugin-load-guard';
import { createTestDatabase, seedProject, seedScene, seedTrack } from '../../test/helpers/create-test-database';

type RpcCall = jest.Mock<
  (method: string, params?: unknown, retryCount?: number, timeoutMs?: number) => Promise<BridgeResult<unknown>>
>;

function stubbedEngine(): { engine: EngineClient; callMethod: RpcCall } {
  const engine = new EngineClient({ enginePort: 1 });
  const callMethod: RpcCall = jest.fn(async (method: string): Promise<BridgeResult<unknown>> => {
    if (method === 'plugin.loadBuiltIn') return { ok: true, data: { success: true, trackId: 'x', builtInName: 'sampler', index: 0 } };
    if (method === 'plugin.load') return { ok: true, data: 1 };
    return { ok: true, data: undefined };
  });
  Object.assign(engine as unknown as Record<string, unknown>, { callMethod });
  return { engine, callMethod };
}

const FROZEN = '2019';
const LIVE = '2854';

function setEnabledCalls(callMethod: RpcCall): unknown[] {
  return callMethod.mock.calls.filter((c) => c[0] === 'plugin.setEnabled').map((c) => c[1]);
}

describe('S-037 frozen-track plugin-load guard', () => {
  beforeEach(async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    testDb = await createTestDatabase();
    const project = seedProject(testDb);
    currentProjectId = project.id;
    const scene = seedScene(testDb, project.id);
    for (const engineTrackId of [FROZEN, LIVE]) {
      const t = seedTrack(testDb, { project_id: project.id, scene_id: scene.id, engine_track_id: engineTrackId });
      if (engineTrackId === FROZEN) {
        testDb
          .prepare(
            `INSERT INTO track_freezes (id, project_id, scene_id, track_id, track_kind, freeze_hash, wav_path,
               plugin_deps_json, chain_state_json, clip_gain_db, snapshot_json, is_active, created_at)
             VALUES ('frz-1', ?, ?, ?, 'synth', 'h', '/tmp/stem.wav', '[]', NULL, 0, NULL, 1, ?)`
          )
          .run(project.id, scene.id, t.id, new Date().toISOString());
      }
    }
    setPluginLoadGuard(disablePluginIfTrackFrozen);
  });

  afterEach(() => {
    setPluginLoadGuard(null);
    testDb.close();
    jest.restoreAllMocks();
  });

  it('a LIVE track keeps its new plugin enabled', async () => {
    const { engine, callMethod } = stubbedEngine();
    await engine.loadBuiltInPlugin(LIVE, 'sampler', 0);
    await engine.loadPlugin(LIVE, 'VST3-Surge XT-4e479fad-190e4fbd');
    expect(setEnabledCalls(callMethod)).toEqual([]);
  });

  it('the freeze lookup is PROJECT-scoped: the same engine id in another project is not frozen', async () => {
    const other = seedProject(testDb);
    currentProjectId = other.id;
    const { engine, callMethod } = stubbedEngine();
    await engine.loadBuiltInPlugin(FROZEN, 'sampler', 0);
    expect(setEnabledCalls(callMethod)).toEqual([]);
  });

  it('a failed load runs no guard', async () => {
    const { engine, callMethod } = stubbedEngine();
    callMethod.mockResolvedValueOnce({ ok: false, error: 'built-in not found' });
    await engine.loadBuiltInPlugin(FROZEN, 'sampler', 0);
    expect(setEnabledCalls(callMethod)).toEqual([]);
  });

  it('without an installed guard (tests, headless) nothing extra happens', async () => {
    setPluginLoadGuard(null);
    const { engine, callMethod } = stubbedEngine();
    await engine.loadBuiltInPlugin(FROZEN, 'sampler', 0);
    expect(setEnabledCalls(callMethod)).toEqual([]);
  });

  it('a throwing guard never fails the load', async () => {
    setPluginLoadGuard(async () => {
      throw new Error('boom');
    });
    const { engine } = stubbedEngine();
    const result = await engine.loadBuiltInPlugin(FROZEN, 'sampler', 0);
    expect(result.ok).toBe(true);
    await expect(runPluginLoadGuard(engine, FROZEN, 0)).resolves.toBeUndefined();
  });

  it('getPluginList passes a longer timeout only when asked (the S-037 retry), else the transport default', async () => {
    const { engine, callMethod } = stubbedEngine();
    await engine.getPluginList(LIVE);
    await engine.getPluginList(LIVE, { timeoutMs: 15000 });
    expect(callMethod.mock.calls[0]).toEqual(['plugin.list', { trackId: LIVE }]);
    expect(callMethod.mock.calls[1]).toEqual(['plugin.list', { trackId: LIVE }, 0, 15000]);
  });
});
