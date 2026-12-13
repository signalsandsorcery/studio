/**
 * S-027 route on create (H2 for loops, and the host half of gap G1 for MIDI
 * panels): the engine creates every track as a DIRECT child of the scene
 * folder, and nothing re-read the bus when a track was born, so a new track
 * sat outside an engaged bus — dry of its FX, not under its fader — until the
 * next scene change. `routeTrackToEngagedPanelBus` joins it at birth.
 *
 * Contract under test: routes only into an ENGAGED bus of the owning panel in
 * THAT project + scene; never engages; never throws; never fails the create.
 *
 * Real in-memory SQLite; ONLY the engine is faked (FakePanelBusEngine, which
 * models the folder hierarchy).
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';
import { randomUUID } from 'crypto';
import { FakePanelBusEngine } from '../../../test/helpers/fake-panel-bus-engine';

let testDb: Database.Database;
let engine = new FakePanelBusEngine();

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(engine)),
  onSharedEngineEvent: jest.fn().mockReturnValue(() => {}),
}));

jest.mock('../../ipc', () => ({
  registerTrackIdMapping: jest.fn(),
  registerSampleTrackIdMapping: jest.fn(),
  registerTrackIdMappingIfNeeded: jest.fn(),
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

import { LOOPS_PLUGIN_ID, panelBusIdFor, routeSampleTrackToLoopsBus, routeTrackToEngagedPanelBus } from '../panel-bus-route';
import { PANEL_BUS_KEY } from '../plugin-host-mixins/bus';
import {
  createTestDatabase,
  seedProject,
  seedScene,
  type ProjectSeed,
  type SceneSeed,
} from '../../../test/helpers/create-test-database';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

const SYNTH = '@signalsandsorcery/synth-generator';

describe('S-027 route on create', () => {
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

  function writeBlob(pluginId: string, value: unknown, projectId: string = project.id): void {
    testDb
      .prepare(
        `INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value) VALUES (?, ?, ?, 'scene', ?, ?, ?)`
      )
      .run(randomUUID(), pluginId, projectId, scene.id, PANEL_BUS_KEY, JSON.stringify(value));
  }

  const engagedBlob = { version: 1, engaged: true, volume: 0, muted: false, soloed: false, fx: [] };

  /** An engaged, realized bus for `pluginId` in the scene (blob + engine folder). */
  async function engagedBus(pluginId: string): Promise<string> {
    writeBlob(pluginId, engagedBlob);
    const id = panelBusIdFor(pluginId, scene.id);
    await engine.createPanelBus(sceneFolder, pluginId === LOOPS_PLUGIN_ID ? 'sample' : 'midi', id);
    return engine.bus(id)!.folderId;
  }

  // ==========================================================================
  // The helper
  // ==========================================================================

  describe('routeTrackToEngagedPanelBus', () => {

    it('reports failed — never throws — when the engine refuses or throws', async () => {
      await engagedBus(LOOPS_PLUGIN_ID);
      const t = engine.addTrack({ name: 'loop', parentId: sceneFolder });
      engine.failRoutes = 1;
      expect(await routeSampleTrackToLoopsBus(engine, { projectId: project.id, sceneId: scene.id, engineTrackId: t })).toBe('failed');

      const throwing = {
        routePanelBusTrack: async (): Promise<never> => {
          throw new Error('socket closed');
        },
      };
      expect(await routeSampleTrackToLoopsBus(throwing, { projectId: project.id, sceneId: scene.id, engineTrackId: t })).toBe('failed');
    });

    it('skips when the project, scene or track id is missing', async () => {
      await engagedBus(SYNTH);
      for (const target of [
        { pluginId: SYNTH, projectId: null, sceneId: scene.id, engineTrackId: 't' },
        { pluginId: SYNTH, projectId: project.id, sceneId: undefined, engineTrackId: 't' },
        { pluginId: SYNTH, projectId: project.id, sceneId: scene.id, engineTrackId: '' },
      ]) {
        expect(await routeTrackToEngagedPanelBus(engine, target)).toBe('skipped');
      }
      expect(engine.called('routePanelBusTrack')).toEqual([]);
    });
  });

  // ==========================================================================
  // createSampleTrackInScene (the panel, fits, crossfade/fade/effect tracks,
  // the riser tool and the Transition Designer all place loops through it)
  // ==========================================================================

  // ==========================================================================
  // host.createTrack — gap G1 for every MIDI panel
  // ==========================================================================

});
