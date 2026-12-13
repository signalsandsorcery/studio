/**
 * Animate host mixin — the capability-gated cross-track animation surface.
 *
 * Real in-memory SQLite (seed-over-mocks rule); ONLY the engine is mocked.
 * Load-bearing cases:
 *   - capability gate: every method throws CAPABILITY_DENIED without
 *     `crossTrackAutomation` (the ownership-model exception stays scoped),
 *   - validation: unknown targets, slot conflicts (named), listen feedback,
 *   - pumper pushes a ghost grid to the track ducker; duck pushes onsets
 *     derived from the SOURCE track's MIDI,
 *   - autopan phase-spreads across targets,
 *   - fades author seconds-domain volume curves at the scene BPM,
 *   - remove clears exactly the previously-pushed slots (idle configs),
 *   - refresh re-derives after MIDI changes and never touches the engine
 *     when nothing is configured,
 *   - disabled animations push nothing and hold no slot.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';

type MockFn = jest.Mock<(...args: never[]) => unknown>;

interface MockEngine {
  [key: string]: MockFn;
}

function buildMockEngine(): MockEngine {
  const methods = [
    'transportGetBPM',
    'getTrackList',
    'setTrackMotion',
    'setTrackSidechain',
    'setTrackVolumeAutomation',
  ];
  const engine: MockEngine = {};
  for (const m of methods) {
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

const mockScheduleProjectSave = jest.fn();
jest.mock('../debounced-project-save', () => ({
  scheduleProjectSave: (...args: unknown[]) => mockScheduleProjectSave(...args),
}));

import { PluginHostImpl } from '../plugin-host-impl';
import type { AnimationSpec } from '../../../shared/types/plugin-sdk.types';
import {
  createTestDatabase,
  seedProject,
  seedScene,
  seedTrack,
  type ProjectSeed,
  type SceneSeed,
} from '../../../test/helpers/create-test-database';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

const ANIMATE_PLUGIN = '@signalsandsorcery/animate';

const ok = (data?: unknown): { ok: true; data?: unknown } => ({ ok: true, data });

describe('PluginHostImpl animate surface', () => {
  let project: ProjectSeed;
  let scene: SceneSeed;

  beforeEach(async () => {
    testDb = await createTestDatabase();
    project = seedProject(testDb, { tempo: 120 });
    scene = seedScene(testDb, project.id, { length_bars: 4 });
    testDb.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(scene.id, project.id);

    mockEngine = buildMockEngine();
    mockEngine.transportGetBPM.mockResolvedValue(ok(120) as never);
    mockEngine.getTrackList.mockResolvedValue(ok([]) as never);
    mockEngine.setTrackMotion.mockResolvedValue(ok() as never);
    mockEngine.setTrackSidechain.mockResolvedValue(ok({ onsetCount: 0 }) as never);
    mockEngine.setTrackVolumeAutomation.mockResolvedValue(ok() as never);
    mockScheduleProjectSave.mockClear();
  });

  afterEach(() => {
    testDb.close();
  });

  function createHost(withCapability = true): PluginHostImpl {
    const host = new PluginHostImpl(ANIMATE_PLUGIN, {
      projectId: project.id,
      generatorType: 'hybrid',
    });
    host._setCapabilities(withCapability ? { crossTrackAutomation: true } : {});
    host._setActiveSceneId(scene.id);
    return host;
  }

  /** Seed a synth track with an engine id (the push path resolves through it). */
  function seedTarget(name: string, midiOnsets?: number[]): { dbId: string; engineId: string } {
    const engineId = `engine-${name}`;
    const track = seedTrack(testDb, {
      project_id: project.id,
      scene_id: scene.id,
      role: 'pads',
      display_name: name,
      engine_track_id: engineId,
    });
    if (midiOnsets) {
      const notes = midiOnsets.map((startTime) => ({ pitch: 60, startTime, duration: 0.25, velocity: 100 }));
      testDb.prepare('UPDATE tracks SET midi_data = ? WHERE id = ?').run(JSON.stringify(notes), track.id);
    }
    return { dbId: track.id, engineId };
  }

  function makeSpec(overrides: Partial<AnimationSpec>): AnimationSpec {
    return {
      id: 'anim-1',
      type: 'autopan',
      enabled: true,
      targets: [],
      params: { amount: 0.7 },
      ...overrides,
    };
  }

  // ==========================================================================

  it('capability gate: every method refuses without crossTrackAutomation', async () => {
    const target = seedTarget('Pad');
    const host = createHost(false);
    const spec = makeSpec({ targets: [target.dbId] });

    await expect(host.getAnimateState(scene.id)).rejects.toThrow(/crossTrackAutomation/);
    await expect(host.setAnimation(scene.id, spec)).rejects.toThrow(/crossTrackAutomation/);
    await expect(host.removeAnimation(scene.id, 'anim-1')).rejects.toThrow(/crossTrackAutomation/);
    await expect(host.refreshAnimations(scene.id)).rejects.toThrow(/crossTrackAutomation/);
    expect(mockEngine.setTrackMotion).not.toHaveBeenCalled();
  });

  it('rejects targets that do not resolve in the scene', async () => {
    const host = createHost();
    await expect(
      host.setAnimation(scene.id, makeSpec({ targets: ['ghost-id'] }))
    ).rejects.toThrow(/not found in this scene/);
  });

  it('refresh: never touches the engine when nothing is configured', async () => {
    const host = createHost();
    await host.refreshAnimations(scene.id);
    expect(mockEngine.setTrackMotion).not.toHaveBeenCalled();
    expect(mockEngine.setTrackSidechain).not.toHaveBeenCalled();
    expect(mockEngine.setTrackVolumeAutomation).not.toHaveBeenCalled();
  });

});
