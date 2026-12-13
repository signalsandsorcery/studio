/**
 * Relative (morph) writes must latch their origin on the sound the track
 * ACTUALLY has right now.
 *
 * `setSynthParameters(..., {relative: true})` composes each delta against a
 * base captured on the first relative write, because a morph dial sends
 * "delta from the dial centre" on every move and re-reading the live value
 * would accumulate. That base is cached per track, so anything that replaces
 * the instrument's state — shuffling a preset, restoring a project, an agent
 * applying a sound — has to drop it. Left stale, the next dial move drags the
 * track back toward the patch the user just replaced.
 *
 * Real in-memory SQLite (seed-over-mocks rule); ONLY the engine is mocked.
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

// The freeze gate runs on every state write; it needs no DB opinion here.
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
const TRACK = 'engine-track-1';
const PARAM = 'A Filter 1 Cutoff';

const ok = (data?: unknown): { ok: true; data?: unknown } => ({ ok: true, data });

/**
 * Surge reports ~776 parameters; the cache only engages above
 * MIN_CACHEABLE_PARAM_COUNT (64), so a realistic list is required for this
 * test to exercise the cached path at all.
 */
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

describe('relative-write base re-latches after the sound is replaced', () => {
  let project: ProjectSeed;
  let scene: SceneSeed;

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
    // every track starts life sitting at cutoff 0.40
    mockEngine.listPluginParameters.mockResolvedValue(ok(paramList(0.4)) as never);

    invalidateParamCache(); // the cache is module-level: isolate the tests
  });

  afterEach(() => {
    testDb.close();
    invalidateParamCache();
  });

  function createHost(): PluginHostImpl {
    const host = new PluginHostImpl(PLUGIN, { projectId: project.id, generatorType: 'midi' });
    host._setCapabilities({ requiresSurgeXT: true });
    host._setActiveSceneId(scene.id);
    host._addOwnedTrack(TRACK);
    return host;
  }

  /** Absolute values the engine was asked to write for the cutoff parameter. */
  function cutoffWrites(): number[] {
    return (mockEngine.setPluginParameter.mock.calls as unknown[][])
      .filter((c) => c[2] === 0)
      .map((c) => Math.round((c[3] as number) * 1e6) / 1e6);
  }

  it('S-631 AMEND A1 (D-418 identical): no parameters returns before the engine is asked for', async () => {
    const host = createHost();
    const { getSharedEngine } = await import('../../../audio-engine/engine-client');
    (getSharedEngine as unknown as jest.Mock).mockClear();
    await host.setSynthParameters(TRACK, {}, 0);
    expect(getSharedEngine).not.toHaveBeenCalled();
    expect(mockEngine.listPluginParameters).not.toHaveBeenCalled();
  });

  it('latches the origin once so repeated deltas do not accumulate', async () => {
    const host = createHost();

    await host.setSynthParameters(TRACK, { [PARAM]: 0.2 }, 0, { relative: true });
    await host.setSynthParameters(TRACK, { [PARAM]: 0.3 }, 0, { relative: true });
    await host.setSynthParameters(TRACK, { [PARAM]: 0 }, 0, { relative: true });

    // 0.4 + each delta — never 0.4+0.2 then 0.6+0.3
    expect(cutoffWrites()).toEqual([0.6, 0.7, 0.4]);
  });

  it('re-latches after setPluginState — the post-shuffle dial move', async () => {
    const host = createHost();
    await host.setSynthParameters(TRACK, { [PARAM]: 0.2 }, 0, { relative: true });
    expect(cutoffWrites()).toEqual([0.6]);

    // the user shuffles a preset: the track now sits somewhere else entirely
    mockEngine.listPluginParameters.mockResolvedValue(ok(paramList(0.7)) as never);
    await host.setPluginState(TRACK, 0, 'bmV3LXN0YXRl');

    await host.setSynthParameters(TRACK, { [PARAM]: 0.2 }, 0, { relative: true });

    expect(cutoffWrites()).toEqual([0.6, 0.9]);
  });

  it('re-latches after setRawPluginState', async () => {
    const host = createHost();
    await host.setSynthParameters(TRACK, { [PARAM]: 0.1 }, 0, { relative: true });

    mockEngine.listPluginParameters.mockResolvedValue(ok(paramList(0.8)) as never);
    await host.setRawPluginState(TRACK, 0, 'cmF3LXN0YXRl');
    await host.setSynthParameters(TRACK, { [PARAM]: 0.1 }, 0, { relative: true });

    expect(cutoffWrites()).toEqual([0.5, 0.9]);
  });

  it('re-latches after the instrument itself is removed', async () => {
    const host = createHost();
    await host.setSynthParameters(TRACK, { [PARAM]: 0.1 }, 0, { relative: true });

    mockEngine.listPluginParameters.mockResolvedValue(ok(paramList(0.2)) as never);
    await host.removePlugin(TRACK, 0);
    await host.setSynthParameters(TRACK, { [PARAM]: 0.1 }, 0, { relative: true });

    expect(cutoffWrites()).toEqual([0.5, 0.3]);
  });

  it('keeps each track on its own origin', async () => {
    const host = createHost();
    const other = 'engine-track-2';
    host._addOwnedTrack(other);

    await host.setSynthParameters(TRACK, { [PARAM]: 0.2 }, 0, { relative: true });
    mockEngine.listPluginParameters.mockResolvedValue(ok(paramList(0.1)) as never);
    await host.setSynthParameters(other, { [PARAM]: 0.2 }, 0, { relative: true });
    // replacing the OTHER track's sound must not disturb this one's origin
    await host.setPluginState(other, 0, 'b3RoZXI=');
    mockEngine.listPluginParameters.mockResolvedValue(ok(paramList(0.4)) as never);
    await host.setSynthParameters(TRACK, { [PARAM]: 0.3 }, 0, { relative: true });

    expect(cutoffWrites()).toEqual([0.6, 0.3, 0.7]);
  });
});
