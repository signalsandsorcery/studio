/**
 * paramTableCache invalidation MATRIX.
 *
 * The cache (plugin-host-mixins/instrument.ts) is module-level, keyed
 * `${trackId}:${pluginIndex}`, and holds the relative-write origin — the
 * classic stale-cache shape called out in the 2026-08 review. Existing suites
 * covered the preset re-latch path; this matrix pins EVERY mutation class
 * that must drop the table, plus the isolation and mid-load-guard properties:
 *
 *   loadSynthPlugin / removePlugin / setPluginState / setRawPluginState /
 *   instrument swap → next read re-lists from the engine
 *   sibling track's entry survives another track's invalidation
 *   a short (mid-load) parameter list is never cached
 *
 * Same harness as plugin-host-relative-base.test.ts: real in-memory SQLite,
 * only the engine mocked.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';

type MockFn = jest.Mock<(...args: never[]) => unknown>;

interface MockEngine {
  [key: string]: MockFn;
}

function buildMockEngine(): MockEngine {
  const engine: MockEngine = {};
  for (const m of [
    'listPluginParameters',
    'setPluginParameter',
    'setPluginState',
    'setRawPluginState',
    'getPluginList',
    'loadPlugin',
    'removePlugin',
    'getTrackList',
  ]) {
    engine[m] = jest.fn() as MockFn;
  }
  return engine;
}

let testDb: Database.Database;
let mockEngine: MockEngine = buildMockEngine();

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(mockEngine)),
  onSharedEngineEvent: jest.fn().mockReturnValue(() => {}),
}));

jest.mock('../debounced-project-save', () => ({
  scheduleProjectSave: jest.fn(),
}));

jest.mock('../track-freeze-service', () => ({
  autoUnfreezeForSoundEdit: jest.fn().mockResolvedValue(undefined as never),
}));

import { PluginHostImpl } from '../plugin-host-impl';
import { invalidateParamCache } from '../plugin-host-mixins/instrument';
import {
  createTestDatabase,
  seedProject,
  seedScene,
  type ProjectSeed,
  type SceneSeed,
} from '../../../test/helpers/create-test-database';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

const PLUGIN = '@signalsandsorcery/timbre-graph';
const TRACK_A = 'engine-track-A';
const TRACK_B = 'engine-track-B';
const PARAM = 'A Filter 1 Cutoff';

const ok = (data?: unknown): { ok: true; data?: unknown } => ({ ok: true, data });

/** ≥64 params so the cache engages (MIN_CACHEABLE_PARAM_COUNT guard). */
function paramList(cutoffValue: number): Array<{
  name: string;
  currentValue: number;
  rangeMin: number;
  rangeMax: number;
}> {
  const list = [{ name: PARAM, currentValue: cutoffValue, rangeMin: 0, rangeMax: 1 }];
  for (let i = 0; i < 80; i++) {
    list.push({ name: `Filler ${i}`, currentValue: 0.5, rangeMin: 0, rangeMax: 1 });
  }
  return list;
}

describe('paramTableCache invalidation matrix', () => {
  let project: ProjectSeed;
  let scene: SceneSeed;
  let host: PluginHostImpl;

  beforeEach(async () => {
    testDb = await createTestDatabase();
    project = seedProject(testDb, { tempo: 120 });
    scene = seedScene(testDb, project.id, { length_bars: 4 });
    testDb.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(scene.id, project.id);

    mockEngine = buildMockEngine();
    mockEngine.setPluginParameter.mockResolvedValue(ok() as never);
    mockEngine.setPluginState.mockResolvedValue(ok() as never);
    mockEngine.setRawPluginState.mockResolvedValue(ok({ success: true }) as never);
    mockEngine.loadPlugin.mockResolvedValue(ok() as never);
    mockEngine.removePlugin.mockResolvedValue(ok() as never);
    mockEngine.getPluginList.mockResolvedValue(ok([]) as never);
    mockEngine.getTrackList.mockResolvedValue(ok([]) as never);
    mockEngine.listPluginParameters.mockResolvedValue(ok(paramList(0.4)) as never);

    host = new PluginHostImpl(PLUGIN, { projectId: project.id, generatorType: 'midi' });
    host._setCapabilities({ requiresSurgeXT: true });
    host._setActiveSceneId(scene.id);
    host._addOwnedTrack(TRACK_A);
    host._addOwnedTrack(TRACK_B);

    invalidateParamCache(); // module-level cache: isolate tests
  });

  afterEach(() => {
    testDb.close();
    invalidateParamCache();
  });

  /** Write one param; returns how many times the engine was re-listed so far. */
  async function write(track: string, value = 0.5): Promise<number> {
    await host.setSynthParameters(track, { [PARAM]: value });
    return mockEngine.listPluginParameters.mock.calls.length;
  }

  it('caches the table across writes (baseline: no invalidation → one list)', async () => {
    expect(await write(TRACK_A)).toBe(1);
    expect(await write(TRACK_A)).toBe(1); // served from cache
  });

  it('re-lists after loadSynthPlugin', async () => {
    await write(TRACK_A);
    await host.loadSynthPlugin(TRACK_A, 'Surge XT');
    expect(await write(TRACK_A)).toBe(2);
  });

  it('re-lists after removePlugin', async () => {
    await write(TRACK_A);
    await host.removePlugin(TRACK_A, 0);
    expect(await write(TRACK_A)).toBe(2);
  });

  it('re-lists after setPluginState (preset/state write)', async () => {
    await write(TRACK_A);
    await host.setPluginState(TRACK_A, 0, 'c3RhdGU=');
    expect(await write(TRACK_A)).toBe(2);
  });

  it('re-lists after setRawPluginState', async () => {
    await write(TRACK_A);
    await host.setRawPluginState(TRACK_A, 0, 'c3RhdGU=');
    expect(await write(TRACK_A)).toBe(2);
  });

  it("a sibling track's cache SURVIVES another track's invalidation", async () => {
    await write(TRACK_A); // list #1 (A)
    await host.setSynthParameters(TRACK_B, { [PARAM]: 0.6 }); // list #2 (B)
    expect(mockEngine.listPluginParameters.mock.calls.length).toBe(2);

    await host.loadSynthPlugin(TRACK_A, 'Surge XT'); // invalidates A only

    await host.setSynthParameters(TRACK_B, { [PARAM]: 0.7 }); // B still cached
    expect(mockEngine.listPluginParameters.mock.calls.length).toBe(2);
    await write(TRACK_A); // A re-lists
    expect(mockEngine.listPluginParameters.mock.calls.length).toBe(3);
  });

  it('argless invalidateParamCache clears every entry', async () => {
    await write(TRACK_A);
    await host.setSynthParameters(TRACK_B, { [PARAM]: 0.6 });
    invalidateParamCache();
    await write(TRACK_A);
    await host.setSynthParameters(TRACK_B, { [PARAM]: 0.7 });
    expect(mockEngine.listPluginParameters.mock.calls.length).toBe(4);
  });

  it('never caches a suspiciously short (mid-load) parameter list', async () => {
    mockEngine.listPluginParameters.mockResolvedValue(
      ok([{ name: PARAM, currentValue: 0.4, rangeMin: 0, rangeMax: 1 }]) as never,
    );
    await write(TRACK_A);
    // A second write must re-list — caching the short list would make the
    // shortfall permanent for the life of the track.
    expect(await write(TRACK_A)).toBe(2);
  });

  it('per-pluginIndex entries are independent', async () => {
    await host.setSynthParameters(TRACK_A, { [PARAM]: 0.5 }, 0);
    await host.setSynthParameters(TRACK_A, { [PARAM]: 0.5 }, 1); // different index → own list
    expect(mockEngine.listPluginParameters.mock.calls.length).toBe(2);
    await host.setSynthParameters(TRACK_A, { [PARAM]: 0.6 }, 1); // cached
    expect(mockEngine.listPluginParameters.mock.calls.length).toBe(2);
  });
});
