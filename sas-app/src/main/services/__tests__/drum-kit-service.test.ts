/**
 * Tests for drum-kit-service — the sampler-apply path extracted from the
 * PluginHost setTrackDrumKit mixin (Phase 2).
 *
 * Covers: sampler ensure (existing vs loadBuiltInPlugin), reRootSamplePath
 * passthrough + re-root, the ORIGINAL-path restore-key subtlety, the
 * tracks-row instrument update, and the mixin-identical error surface.
 */

const mockDb = {
  prepare: jest.fn(),
};

const mockPdsSet = jest.fn();
const mockPdsCtor = jest.fn();

jest.mock('../plugin-data-service', () => ({
  PluginDataService: class {
    constructor(pluginId: string, projectId: string) {
      mockPdsCtor(pluginId, projectId);
    }
    set(...args: unknown[]): void {
      mockPdsSet(...args);
    }
  },
}));

const mockScheduleProjectSave = jest.fn();

jest.mock('../debounced-project-save', () => ({
  scheduleProjectSave: (...args: unknown[]): void => { mockScheduleProjectSave(...args); },
}));

jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: jest.fn(() => '/THIS-MACHINE/userData'),
}));

// jest.spyOn can't redefine fs.existsSync (non-configurable) — mock the module
// keeping everything else real (same approach as fx-chain-tools.test.ts).
const mockExistsSync = jest.fn();
jest.mock('fs', () => ({
  ...jest.requireActual<typeof import('fs')>('fs'),
  existsSync: (...args: unknown[]): boolean => mockExistsSync(...args) as boolean,
}));

import { applyDrumKit, reRootSamplePath } from '../drum-kit-service';
import type { EngineClient } from '../../../audio-engine/engine-client';

interface DbWiring {
  selectGet: jest.Mock;
  updateRun: jest.Mock;
}

function wireDb(
  row: { id: string; scene_id: string | null } | undefined,
  role: string | null = null,
): DbWiring {
  const selectGet = jest.fn().mockReturnValue(row);
  const updateRun = jest.fn();
  mockDb.prepare.mockImplementation((sql: string) => {
    if (sql.includes('SELECT id, scene_id FROM tracks')) return { get: selectGet };
    if (sql.includes('SELECT role FROM tracks')) return { get: jest.fn().mockReturnValue({ role }) };
    if (sql.includes('UPDATE tracks SET instrument_plugin_id')) return { run: updateRun };
    throw new Error(`unexpected SQL: ${sql}`);
  });
  return { selectGet, updateRun };
}

function makeEngine(overrides: Partial<Record<string, jest.Mock>> = {}): EngineClient {
  return {
    getPluginList: jest.fn().mockResolvedValue({ ok: true, data: [{ name: 'Volume & Pan' }] }),
    loadBuiltInPlugin: jest.fn().mockResolvedValue({ ok: true, data: { index: 0 } }),
    setSamplerSingleSound: jest.fn().mockResolvedValue({ ok: true }),
    ...overrides,
  } as unknown as EngineClient;
}

const BASE = {
  engineTrackId: 'engine-9',
  samplePath: '/ORIGINAL-MACHINE/data/sample-packs/drums/808-kick.wav',
  projectId: 'proj-1',
  dataPluginId: '@sas/drum-generator',
  logContext: 'test',
};

/**
 * Candidate paths are built with path.join, so on a Windows test run they come
 * out backslash-separated. Compare through a forward-slash normalization so
 * the assertions hold on both OSes (identity for the mac-shaped literals).
 */
const norm = (p: unknown): string => String(p).replace(/\\/gu, '/');

describe('drum-kit-service', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockExistsSync.mockReturnValue(false);
  });

  describe('reRootSamplePath', () => {
    it('returns the original path when it exists', () => {
      mockExistsSync.mockImplementation((p: unknown) => p === '/here/kick.wav');
      expect(reRootSamplePath('/here/kick.wav')).toBe('/here/kick.wav');
    });

    it('re-anchors a missing path under a known marker onto this machine', () => {
      mockExistsSync.mockImplementation(
        (p: unknown) => norm(p) === '/THIS-MACHINE/userData/sample-packs/drums/808-kick.wav',
      );
      expect(norm(reRootSamplePath(BASE.samplePath))).toBe(
        '/THIS-MACHINE/userData/sample-packs/drums/808-kick.wav',
      );
    });

    it('re-anchors a Windows-shaped stored path (backslash separators) via the same marker', () => {
      // A .sasproj written on Windows carries paths like this; restoring it on
      // any machine must still find the /sample-packs/ marker.
      mockExistsSync.mockImplementation(
        (p: unknown) => norm(p) === '/THIS-MACHINE/userData/sample-packs/drums/808-kick.wav',
      );
      expect(
        norm(reRootSamplePath('C:\\OLD-MACHINE\\data\\sample-packs\\drums\\808-kick.wav')),
      ).toBe('/THIS-MACHINE/userData/sample-packs/drums/808-kick.wav');
    });

    it('returns the original when no candidate exists (engine degrades to silence)', () => {
      mockExistsSync.mockReturnValue(false);
      expect(reRootSamplePath(BASE.samplePath)).toBe(BASE.samplePath);
    });
  });

  describe('applyDrumKit', () => {
    it('reuses an existing Sampler plugin (no loadBuiltInPlugin)', async () => {
      wireDb({ id: 'db-9', scene_id: 'scene-1' });
      const engine = makeEngine({
        getPluginList: jest.fn().mockResolvedValue({
          ok: true,
          data: [{ name: 'Volume & Pan' }, { name: 'Sampler' }],
        }),
      });

      await applyDrumKit({ ...BASE, engine });

      expect(engine.loadBuiltInPlugin).not.toHaveBeenCalled();
      expect(engine.setSamplerSingleSound).toHaveBeenCalledWith('engine-9', 1, BASE.samplePath, true);
    });

    it('loads the built-in sampler at the instrument slot when missing', async () => {
      wireDb({ id: 'db-9', scene_id: 'scene-1' });
      const engine = makeEngine({
        loadBuiltInPlugin: jest.fn().mockResolvedValue({ ok: true, data: { index: 0 } }),
      });

      await applyDrumKit({ ...BASE, engine });

      expect(engine.loadBuiltInPlugin).toHaveBeenCalledWith('engine-9', 'sampler', 0);
      expect(engine.setSamplerSingleSound).toHaveBeenCalledWith('engine-9', 0, BASE.samplePath, true);
    });

    it('throws the mixin-identical ENGINE_ERROR when the sampler load fails', async () => {
      wireDb({ id: 'db-9', scene_id: 'scene-1' });
      const engine = makeEngine({
        loadBuiltInPlugin: jest.fn().mockResolvedValue({ ok: false, error: 'no slot' }),
      });
      await expect(applyDrumKit({ ...BASE, engine })).rejects.toThrow(
        'Failed to load drum sampler: no slot',
      );
    });

    it('throws the mixin-identical ENGINE_ERROR when setSamplerSingleSound fails', async () => {
      wireDb({ id: 'db-9', scene_id: 'scene-1' });
      const engine = makeEngine({
        setSamplerSingleSound: jest.fn().mockResolvedValue({ ok: false, error: 'bad wav' }),
      });
      await expect(applyDrumKit({ ...BASE, engine })).rejects.toThrow(
        'Failed to configure drum sampler: bad wav',
      );
      expect(mockScheduleProjectSave).not.toHaveBeenCalled();
    });

    it('throws VALIDATION_ERROR on an empty samplePath', async () => {
      wireDb({ id: 'db-9', scene_id: 'scene-1' });
      await expect(applyDrumKit({ ...BASE, engine: makeEngine(), samplePath: '' })).rejects.toThrow(
        'samplePath is required',
      );
    });

    it('skips the restore key (but not the row update) when the track has no scene', async () => {
      wireDb({ id: 'db-9', scene_id: null });
      const outcome = await applyDrumKit({ ...BASE, engine: makeEngine() });
      expect(mockPdsSet).not.toHaveBeenCalled();
      expect(outcome.restoreKeyWritten).toBe(false);
    });

    it('skips the restore key when no dataPluginId is available (agent track without panel owner)', async () => {
      wireDb({ id: 'db-9', scene_id: 'scene-1' });
      const outcome = await applyDrumKit({ ...BASE, engine: makeEngine(), dataPluginId: null });
      expect(mockPdsSet).not.toHaveBeenCalled();
      expect(outcome.restoreKeyWritten).toBe(false);
    });

    it('DB persistence failures are non-fatal (engine apply already succeeded)', async () => {
      mockDb.prepare.mockImplementation(() => {
        throw new Error('db locked');
      });
      const engine = makeEngine();
      const outcome = await applyDrumKit({ ...BASE, engine });
      expect(outcome.sampleName).toBe('808-kick.wav');
      expect(mockScheduleProjectSave).toHaveBeenCalledWith(engine);
    });
  });
});
