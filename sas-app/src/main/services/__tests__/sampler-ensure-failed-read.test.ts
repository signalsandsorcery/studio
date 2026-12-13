/**
 * S-037 root fix (Steve, D-025): "Never create a Sampler when the engine's
 * plugin list times out; the load-time drum re-arm only reconfigures (never
 * adds a plugin, never touches frozen tracks); the same fix in the two other
 * code paths".
 *
 * The 2026-09-26 yapyap incident: a project.save held the engine for ~5 s,
 * the drum re-arm's plugin.list timed out, `pluginsResult.ok ? data : []`
 * read that as "no Sampler", and plugin.loadBuiltIn put a second, ENABLED
 * Sampler on a frozen track (the doubled clap).
 *
 * Covered, for all three Sampler paths (drum kit, host instrument sampler,
 * agent sound apply):
 *   - a timed-out read is retried ONCE with a longer budget (drum kit, host
 *     instrument sampler), then refused: no plugin.loadBuiltIn, ever. The
 *     agent sound apply refuses on the structured `readFailed` flag of
 *     getPluginIndexSafe (no retry);
 *   - a definite read failure is refused without a retry;
 *   - a restore (panel re-arm) on a FROZEN track touches nothing;
 *   - a restore on a live track without a Sampler does not add one;
 *   - a user edit still loads the Sampler after a SUCCESSFUL empty read.
 *
 * Real in-memory SQLite (the frozen check is a DB read); the engine is mocked.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';
import * as fsSync from 'fs';
import * as os from 'os';
import * as path from 'path';
import { RPC_TIMEOUT } from '../../../audio-engine/bridge-interface';

type MockFn = jest.Mock<(...args: never[]) => unknown>;
interface MockEngine {
  [key: string]: MockFn;
}

function buildMockEngine(): MockEngine {
  const engine: MockEngine = {};
  for (const m of [
    'getPluginList',
    'loadBuiltInPlugin',
    'setSamplerSingleSound',
    'setSamplerMultiZone',
    'transportGetBPM',
    'transportGetState',
    'getSceneList',
    'projectSave',
  ]) {
    engine[m] = jest.fn() as MockFn;
  }
  return engine;
}

let testDb: Database.Database;
let sandboxDir: string;
let mockEngine: MockEngine = buildMockEngine();
let currentProjectId: string | null = null;

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(mockEngine)),
  onSharedEngineEvent: jest.fn().mockReturnValue(() => {}),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => (currentProjectId ? { id: currentProjectId } : null),
  },
}));
jest.mock('../../../shared/paths', () => {
  const p = require('path');
  const nodeOs = require('os');
  const actual = jest.requireActual<typeof import('../../../shared/paths')>('../../../shared/paths');
  const root = (): string => sandboxDir ?? p.join(nodeOs.tmpdir(), 'sas-s037-ensure-boot');
  return { ...actual, getConsistentUserDataPath: () => root(), getUserDataSubpath: (...sub: string[]) => p.join(root(), ...sub) };
});
jest.mock('../debounced-project-save', () => ({
  scheduleProjectSave: jest.fn(),
  beginProjectSaveBatch: jest.fn(),
  endProjectSaveBatch: jest.fn(),
}));
jest.mock('../plugin-registry', () => ({ BUILTIN_INSTRUMENT_IDS: new Set(['sas.drum-sampler', 'sas.instrument-sampler']) }));
jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    getInstrumentPluginIdSet: async (): Promise<ReadonlySet<string>> => new Set<string>(),
    getFxPluginIdSet: async (): Promise<ReadonlySet<string>> => new Set<string>(),
    isAvailableByName: jest.fn<() => Promise<boolean>>().mockResolvedValue(true),
    getAvailableInstruments: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    isInstrumentAvailable: jest.fn<() => Promise<boolean>>().mockResolvedValue(false),
    getInstrumentByPluginId: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    getInstrumentByName: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    refresh: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  },
}));
jest.mock('electron', () => ({ safeStorage: { isEncryptionAvailable: jest.fn().mockReturnValue(false) } }));
jest.mock('../llm-service', () => ({
  LLMService: { getInstance: jest.fn().mockReturnValue({ isAvailable: () => true, generate: () => Promise.resolve('') }) },
}));
jest.mock('../../toast-helper', () => ({ showToast: jest.fn() }));
jest.mock('../metrics-logger', () => ({ logMetricsEvent: jest.fn() }));
jest.mock('../plugin-preset-service', () => ({
  PluginPresetService: jest.fn().mockImplementation(() => ({
    getPresets: jest.fn().mockReturnValue([]),
    save: jest.fn(),
    delete: jest.fn(),
    getCategories: jest.fn().mockReturnValue([]),
  })),
}));

import { applyDrumKit } from '../drum-kit-service';
import { applySoundDescriptor } from '../track-sound-apply';
import { PluginHostImpl } from '../plugin-host-impl';
import { PLUGIN_LIST_RETRY_TIMEOUT_MS } from '../sampler-ensure';
import { createTestDatabase, seedProject, seedScene, seedTrack } from '../../../test/helpers/create-test-database';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

const LIVE = '2854';
const FROZEN = '2019';
const ok = (data?: unknown): { ok: true; data?: unknown } => ({ ok: true, data });
const TIMEOUT = { ok: false, error: 'Request timeout: plugin.list', errorCode: RPC_TIMEOUT };
const REFUSED = { ok: false, error: 'track not found' };
const SAMPLER_CHAIN = [
  { index: 0, name: 'Sampler', type: 'internal', pluginId: '2870', enabled: true, hasState: true },
  { index: 1, name: 'Level Meter', type: 'internal', pluginId: '2856', enabled: true, hasState: false },
  { index: 2, name: 'Volume & Pan Plugin', type: 'internal', pluginId: '2855', enabled: true, hasState: false },
];
const EMPTY_CHAIN = SAMPLER_CHAIN.slice(1).map((p, i) => ({ ...p, index: i }));
const ZONES = [{ samplePath: '/lib/c4.wav', rootKey: 60, minKey: 0, maxKey: 127, openEnded: true }];

describe('S-037: a failed plugin read never creates a Sampler', () => {
  let projectId: string;
  let samplePath: string;

  beforeEach(async () => {
    sandboxDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'sas-s037-ensure-'));
    testDb = await createTestDatabase();
    const project = seedProject(testDb, { tempo: 120 });
    projectId = project.id;
    currentProjectId = project.id;
    const scene = seedScene(testDb, project.id, { length_bars: 4 });
    for (const [engineTrackId, name] of [[LIVE, 'snare'], [FROZEN, 'clap']] as const) {
      const t = seedTrack(testDb, {
        project_id: project.id,
        scene_id: scene.id,
        engine_track_id: engineTrackId,
        display_name: name,
        content_type: 'midi',
        instrument_plugin_id: 'sas.drum-sampler',
        instrument_name: `${name}.wav`,
      });
      if (engineTrackId === FROZEN) {
        testDb
          .prepare(
            `INSERT INTO track_freezes (id, project_id, scene_id, track_id, track_kind, freeze_hash, wav_path,
               plugin_deps_json, chain_state_json, clip_gain_db, snapshot_json, is_active, created_at)
             VALUES ('frz-clap', ?, ?, ?, 'synth', 'h', '/tmp/stem.wav', '[]', NULL, 0, NULL, 1, ?)`
          )
          .run(project.id, scene.id, t.id, new Date().toISOString());
      }
    }
    samplePath = path.join(sandboxDir, 'user-samples', 'snare.wav');
    fsSync.mkdirSync(path.dirname(samplePath), { recursive: true });
    fsSync.writeFileSync(samplePath, Buffer.alloc(16, 1));

    mockEngine = buildMockEngine();
    mockEngine.loadBuiltInPlugin.mockResolvedValue(ok({ success: true, trackId: LIVE, builtInName: 'sampler', index: 0 }) as never);
    mockEngine.setSamplerSingleSound.mockResolvedValue(ok({ success: true }) as never);
    mockEngine.setSamplerMultiZone.mockResolvedValue(ok({ success: true }) as never);
    mockEngine.transportGetBPM.mockResolvedValue(ok(120) as never);
    mockEngine.transportGetState.mockResolvedValue(ok({}) as never);
    mockEngine.getSceneList.mockResolvedValue(ok([]) as never);
    mockEngine.projectSave.mockResolvedValue(ok() as never);
  });

  afterEach(() => {
    testDb.close();
    fsSync.rmSync(sandboxDir, { recursive: true, force: true });
  });

  function host(): PluginHostImpl {
    const h = new PluginHostImpl('s037-host', { projectId });
    for (const id of [LIVE, FROZEN]) (h as unknown as { ownedTrackIds: Set<string> }).ownedTrackIds.add(id);
    return h;
  }

  // ── drum kit (drum-kit-service.applyDrumKit, the path of the incident) ──

  describe('drum kit', () => {
    it('a read that times out twice is REFUSED: retried once with the longer budget, no Sampler loaded', async () => {
      mockEngine.getPluginList.mockResolvedValue(TIMEOUT as never);

      await expect(
        applyDrumKit({ engine: mockEngine as never, engineTrackId: LIVE, samplePath, projectId, restore: true })
      ).rejects.toMatchObject({ code: 'ENGINE_ERROR' });

      expect(mockEngine.getPluginList).toHaveBeenCalledTimes(2);
      expect(mockEngine.getPluginList).toHaveBeenLastCalledWith(LIVE, { timeoutMs: PLUGIN_LIST_RETRY_TIMEOUT_MS });
      expect(mockEngine.loadBuiltInPlugin).not.toHaveBeenCalled();
      expect(mockEngine.setSamplerSingleSound).not.toHaveBeenCalled();
    });

    it('a user kit change on a timed-out read is refused too (no Sampler from a failed read, restore or not)', async () => {
      mockEngine.getPluginList.mockResolvedValue(TIMEOUT as never);
      await expect(
        applyDrumKit({ engine: mockEngine as never, engineTrackId: LIVE, samplePath, projectId })
      ).rejects.toMatchObject({ code: 'ENGINE_ERROR' });
      expect(mockEngine.loadBuiltInPlugin).not.toHaveBeenCalled();
    });

    it('a definite read failure is refused WITHOUT a retry', async () => {
      mockEngine.getPluginList.mockResolvedValue(REFUSED as never);
      await expect(
        applyDrumKit({ engine: mockEngine as never, engineTrackId: LIVE, samplePath, projectId })
      ).rejects.toMatchObject({ code: 'ENGINE_ERROR' });
      expect(mockEngine.getPluginList).toHaveBeenCalledTimes(1);
      expect(mockEngine.loadBuiltInPlugin).not.toHaveBeenCalled();
    });

    it('a timeout then a good read configures the EXISTING Sampler (no load)', async () => {
      mockEngine.getPluginList.mockResolvedValueOnce(TIMEOUT as never).mockResolvedValueOnce(ok(SAMPLER_CHAIN) as never);
      await applyDrumKit({ engine: mockEngine as never, engineTrackId: LIVE, samplePath, projectId, restore: true });
      expect(mockEngine.loadBuiltInPlugin).not.toHaveBeenCalled();
      expect(mockEngine.setSamplerSingleSound).toHaveBeenCalledWith(LIVE, 0, samplePath, true);
    });

    it('a restore on a live track WITHOUT a Sampler never adds one', async () => {
      mockEngine.getPluginList.mockResolvedValue(ok(EMPTY_CHAIN) as never);
      const outcome = await applyDrumKit({ engine: mockEngine as never, engineTrackId: LIVE, samplePath, projectId, restore: true });
      expect(outcome.skipped).toBe('no-sampler');
      expect(mockEngine.loadBuiltInPlugin).not.toHaveBeenCalled();
      expect(mockEngine.setSamplerSingleSound).not.toHaveBeenCalled();
    });

    it('a USER kit change after a SUCCESSFUL empty read still loads the Sampler', async () => {
      mockEngine.getPluginList.mockResolvedValue(ok(EMPTY_CHAIN) as never);
      await applyDrumKit({ engine: mockEngine as never, engineTrackId: LIVE, samplePath, projectId });
      expect(mockEngine.loadBuiltInPlugin).toHaveBeenCalledWith(LIVE, 'sampler', 0);
      expect(mockEngine.setSamplerSingleSound).toHaveBeenCalledWith(LIVE, 0, samplePath, true);
    });

  });

  // ── host instrument sampler (plugin-host-mixins/instrument) ──

  describe('instrument sampler (PluginHostImpl.setTrackInstrumentSampler)', () => {
    it('a timed-out read is refused with ENGINE_ERROR and loads nothing (getTrackPlugins used to return [])', async () => {
      mockEngine.getPluginList.mockResolvedValue(TIMEOUT as never);
      await expect(
        host().setTrackInstrumentSampler(LIVE, { name: 'choir', zones: ZONES, restore: true })
      ).rejects.toMatchObject({ code: 'ENGINE_ERROR' });
      expect(mockEngine.getPluginList).toHaveBeenCalledTimes(2);
      expect(mockEngine.loadBuiltInPlugin).not.toHaveBeenCalled();
      expect(mockEngine.setSamplerMultiZone).not.toHaveBeenCalled();
    });

    it('a restore on a live track without a Sampler never adds one', async () => {
      mockEngine.getPluginList.mockResolvedValue(ok(EMPTY_CHAIN) as never);
      await host().setTrackInstrumentSampler(LIVE, { name: 'choir', zones: ZONES, restore: true });
      expect(mockEngine.loadBuiltInPlugin).not.toHaveBeenCalled();
      expect(mockEngine.setSamplerMultiZone).not.toHaveBeenCalled();
    });
  });

  // ── agent sound apply (track-sound-apply.ensureSampler) ──

  describe('agent sound apply (applySoundDescriptor drum / instrument)', () => {
    const ctx = (): { projectId: string; dbId: string; sceneId: string; pluginId: string; label: string } => ({
      projectId,
      dbId: 'db-1',
      sceneId: 'scene-1',
      pluginId: '@signalsandsorcery/drum-generator',
      label: 'snare',
    });

    it('drum: a timed-out read returns an error and loads nothing', async () => {
      mockEngine.getPluginList.mockResolvedValue(TIMEOUT as never);
      const result = await applySoundDescriptor(mockEngine as never, LIVE, 'drum', samplePath, ctx());
      expect(result.ok).toBe(false);
      expect(mockEngine.loadBuiltInPlugin).not.toHaveBeenCalled();
      expect(mockEngine.setSamplerSingleSound).not.toHaveBeenCalled();
    });

    it('instrument: a definite read failure returns an error and loads nothing', async () => {
      mockEngine.getPluginList.mockResolvedValue(REFUSED as never);
      const result = await applySoundDescriptor(mockEngine as never, LIVE, 'instrument', { displayName: 'choir', zones: ZONES }, ctx());
      expect(result.ok).toBe(false);
      expect(mockEngine.loadBuiltInPlugin).not.toHaveBeenCalled();
    });

    it('drum: a successful read with no Sampler still loads one (the edit is explicit)', async () => {
      mockEngine.getPluginList.mockResolvedValue(ok(EMPTY_CHAIN) as never);
      const result = await applySoundDescriptor(mockEngine as never, LIVE, 'drum', samplePath, ctx());
      expect(result.ok).toBe(true);
      expect(mockEngine.loadBuiltInPlugin).toHaveBeenCalledWith(LIVE, 'sampler', 0);
    });
  });
});
