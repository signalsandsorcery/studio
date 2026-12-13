/**
 * S-027: the loops panel gets a scene panel bus like drums (Steve, D-018: "the
 * sas-loops-plugin needs a plugin bus similar to drums such that a compressor
 * or any fx can be applied").
 *
 * The engine bus is track-kind agnostic; what was MIDI-only is the host's idea
 * of which tracks belong to a panel. For the `sample` generator the bus owns
 * the scene's `sample_tracks` rows, resolved to LIVE engine tracks by the
 * stamped `sasTrackId` (project open NULLs `engine_track_id`), and it must
 * never touch `tracks` rows (the legacy NULL-owner rows match a sample query).
 *
 * Real in-memory SQLite (seed-over-mocks rule); ONLY the engine is faked, by a
 * STATEFUL fake that models the folder hierarchy (a stateless listPanelBuses
 * hides adopt/rebuild bugs — see project_panel_bus_proposal).
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';
import { FakePanelBusEngine } from '../../../test/helpers/fake-panel-bus-engine';

let testDb: Database.Database;
let engine = new FakePanelBusEngine();

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(engine)),
  onSharedEngineEvent: jest.fn().mockReturnValue(() => {}),
}));

jest.mock('../debounced-project-save', () => ({
  scheduleProjectSave: jest.fn(),
}));

jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    getAvailableInstruments: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    getAvailableFx: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    getFxByPluginId: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    isInstrumentAvailable: jest.fn<() => Promise<boolean>>().mockResolvedValue(false),
    getInstrumentByPluginId: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    getInstrumentByName: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
  },
}));

jest.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: jest.fn().mockReturnValue(false),
  },
}));

import { PluginHostImpl } from '../plugin-host-impl';
import { PANEL_BUS_KEY, type PanelBusBlob } from '../plugin-host-mixins/bus';
import { restampedPanelBusId } from '../scene-service';
import { createTestDatabase, seedProject, seedScene, type ProjectSeed, type SceneSeed } from '../../../test/helpers/create-test-database';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

const LOOPS = '@signalsandsorcery/loops';

describe('S-027 loops panel bus (host, sample generator)', () => {
  let project: ProjectSeed;
  let scene: SceneSeed;
  let sceneFolder: string;

  beforeEach(async () => {
    engine = new FakePanelBusEngine();
    testDb = await createTestDatabase();
    project = seedProject(testDb, { tempo: 120 });
    scene = seedScene(testDb, project.id, { length_bars: 4 });
    testDb.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(scene.id, project.id);
    sceneFolder = engine.addScene(scene.id);
    testDb.prepare('UPDATE loop_sections SET engine_item_id = ? WHERE id = ?').run(sceneFolder, scene.id);
  });

  afterEach(() => {
    testDb.close();
  });

  function loopsHost(): PluginHostImpl {
    const host = new PluginHostImpl(LOOPS, { projectId: project.id, generatorType: 'sample' });
    host._setActiveSceneId(scene.id);
    return host;
  }

  function readBlob(): PanelBusBlob | null {
    const row = testDb
      .prepare(
        `SELECT value FROM plugin_data WHERE plugin_id = ? AND project_id = ? AND scope = 'scene' AND scope_id = ? AND key = ?`
      )
      .get(LOOPS, project.id, scene.id, PANEL_BUS_KEY) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as PanelBusBlob) : null;
  }

  // ==========================================================================
  // 1. Auto-engage
  // ==========================================================================

  // ==========================================================================
  // 2. Inert
  // ==========================================================================

  it('stays inert with no loops in the scene: no blob and no engine traffic at all', async () => {
    const state = await loopsHost().getPanelBusState(scene.id);

    expect(state.engaged).toBe(false);
    expect(readBlob()).toBeNull();
    expect(engine.calls).toEqual([]);
  });

  // ==========================================================================
  // 3. Never routes `tracks` rows
  // ==========================================================================

  // ==========================================================================
  // 4. Project scoping
  // ==========================================================================

  // ==========================================================================
  // 5. Track list unavailable ≠ no loops
  // ==========================================================================

  // ==========================================================================
  // 6. ADOPT with no FX replay (S-023)
  // ==========================================================================

  // ==========================================================================
  // 8. REBUILD (portable archive import: no marked folder)
  // ==========================================================================

  // ==========================================================================
  // 10. Crossfade pair / fade tracks
  // ==========================================================================

  // ==========================================================================
  // 11. Disengage sticks; an explicit engage clears it
  // ==========================================================================

});

// ============================================================================
// 12. Scene duplicate: the generic marker restamp covers the loops bus id
// ============================================================================

describe('restampedPanelBusId — loops bus marker', () => {
  it('rewrites the scene segment of a loops bus id (the scope has no trailing colon)', () => {
    expect(restampedPanelBusId(`bus:${LOOPS}:scene-a`, 'scene-b')).toBe(`bus:${LOOPS}:scene-b`);
  });
});
