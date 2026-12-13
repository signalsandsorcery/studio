/**
 * Gaps G2 and G4 of S-027: unclaimed legacy `tracks` rows (NULL plugin_id,
 * often NULL content_type — 723 of them on Steve's machine, 16:00 snapshot).
 *
 * G2: the MIDI bus ownership query matched them for EVERY MIDI panel, so two
 *     engaged buses in one scene pulled the same track back and forth on
 *     alternate reads. A bus now routes only rows its panel OWNS; the claim
 *     (adoptSceneTracks) hands a legacy row to exactly one panel first.
 * G4: adoptSceneTracks claimed them for every active plugin, loops included,
 *     re-labelling a MIDI/ghost row as plugin_id=loops, content_type='sample'.
 *     The sample generator now adopts only rows stamped with its own id and
 *     never claims.
 *
 * Real in-memory SQLite; ONLY the engine is faked (FakePanelBusEngine).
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

const SYNTH = '@signalsandsorcery/synth-generator';
const BASS = '@signalsandsorcery/bass-generator';

describe('legacy NULL-owner `tracks` rows (S-027 G2 + G4)', () => {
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

  function host(pluginId: string, generatorType: 'midi' | 'sample'): PluginHostImpl {
    const h = new PluginHostImpl(pluginId, { projectId: project.id, generatorType });
    h._setActiveSceneId(scene.id);
    return h;
  }

  function seedRow(opts: { name: string; pluginId: string | null; contentType: string | null }): { dbId: string; engineId: string } {
    const engineId = engine.addTrack({ name: opts.name, parentId: sceneFolder });
    const row = seedTrack(testDb, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: engineId,
      display_name: opts.name,
      plugin_id: opts.pluginId,
      content_type: opts.contentType,
    });
    return { dbId: row.id, engineId };
  }

  // ==========================================================================
  // G2 — MIDI bus ownership
  // ==========================================================================

  it('a legacy NULL-owner row never engages a MIDI bus on its own', async () => {
    seedRow({ name: 'legacy', pluginId: null, contentType: null });
    seedRow({ name: 'legacy-midi', pluginId: null, contentType: 'midi' });

    const synth = await host(SYNTH, 'midi').getPanelBusState(scene.id);
    const bass = await host(BASS, 'midi').getPanelBusState(scene.id);

    expect(synth.engaged).toBe(false);
    expect(bass.engaged).toBe(false);
    expect(engine.called('createPanelBus')).toEqual([]);
  });

  // ==========================================================================
  // G4 — the sample generator never claims
  // ==========================================================================

});
