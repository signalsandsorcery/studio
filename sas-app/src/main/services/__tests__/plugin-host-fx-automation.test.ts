/**
 * Managed FX presets on the PluginHost surface (SDK 3.0.0).
 *
 * The built-in FX category surface (getTrackFxState / toggleTrackFx / …) was
 * REMOVED with the built-in FX retirement. The one surviving use of engine
 * built-ins is `applyManagedFxPreset` — a closed intent set the host maps to
 * concrete chains internally. These tests pin that contract:
 *
 *   - ownership is asserted (NOT_OWNED for unowned tracks)
 *   - 'safety-limiter' resolves the compressor limiter preset BY NAME
 *     ('Limiter / Safety') — no cross-repo preset-index contract
 *   - the intent set is closed (unknown intents → VALIDATION_ERROR)
 *   - a failed arm surfaces as ENGINE_ERROR (never a silent no-op — this is
 *     ear protection)
 *
 * Real in-memory SQLite (seed-over-mocks rule); the engine-facing
 * fx-toggle-service is mocked at the module seam — its own engine behavior
 * is covered by fx-toggle-service.test.ts.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';

let testDb: Database.Database;

const toggleFxMock = jest.fn<
  (
    trackId: string,
    category: string,
    enabled: boolean,
    presetIndex?: number,
    dryWet?: number
  ) => Promise<{ success: boolean; error?: string }>
>();

jest.mock('../fx-toggle-service', () => ({
  toggleFx: (
    trackId: string,
    category: string,
    enabled: boolean,
    presetIndex?: number,
    dryWet?: number
  ): Promise<{ success: boolean; error?: string }> =>
    toggleFxMock(trackId, category, enabled, presetIndex, dryWet),
}));

jest.mock('../debounced-project-save', () => ({
  scheduleProjectSave: jest.fn(),
}));

import { PluginHostImpl } from '../plugin-host-impl';
import { FX_PRESET_CONFIGS } from '../../../shared/constants/fx-presets';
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

describe('PluginHost managed FX presets', () => {
  let project: ProjectSeed;
  let scene: SceneSeed;

  beforeEach(async () => {
    testDb = await createTestDatabase();
    project = seedProject(testDb, { tempo: 120 });
    scene = seedScene(testDb, project.id, { length_bars: 4 });
    testDb.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(scene.id, project.id);

    toggleFxMock.mockReset();
    toggleFxMock.mockResolvedValue({ success: true });
  });

  afterEach(() => {
    testDb.close();
  });

  function createHost(): PluginHostImpl {
    const host = new PluginHostImpl(PLUGIN, { projectId: project.id, generatorType: 'midi' });
    host._setCapabilities({ requiresSurgeXT: true });
    host._setActiveSceneId(scene.id);
    host._addOwnedTrack(TRACK);
    return host;
  }

  it("arms 'safety-limiter' as the name-resolved compressor limiter preset at full wet", async () => {
    const host = createHost();
    await host.applyManagedFxPreset(TRACK, 'safety-limiter');

    const expectedIndex = FX_PRESET_CONFIGS.compressor.presets.findIndex(
      (p): boolean => p.name === 'Limiter / Safety'
    );
    expect(expectedIndex).toBeGreaterThanOrEqual(0);
    expect(toggleFxMock).toHaveBeenCalledTimes(1);
    expect(toggleFxMock).toHaveBeenCalledWith(TRACK, 'compressor', true, expectedIndex, 1.0);
  });

  it('throws NOT_OWNED for an unowned track and never reaches the engine', async () => {
    const host = createHost();
    await expect(host.applyManagedFxPreset('unowned-track', 'safety-limiter')).rejects.toMatchObject({
      code: 'NOT_OWNED',
    });
    expect(toggleFxMock).not.toHaveBeenCalled();
  });

  it('rejects unknown intents with VALIDATION_ERROR (closed set — no category back door)', async () => {
    const host = createHost();
    await expect(
      host.applyManagedFxPreset(TRACK, 'reverb' as unknown as 'safety-limiter')
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(toggleFxMock).not.toHaveBeenCalled();
  });

  it('surfaces a failed arm as ENGINE_ERROR (ear protection must be loud)', async () => {
    toggleFxMock.mockResolvedValue({ success: false, error: 'engine unreachable' });
    const host = createHost();
    await expect(host.applyManagedFxPreset(TRACK, 'safety-limiter')).rejects.toMatchObject({
      code: 'ENGINE_ERROR',
    });
  });
});
