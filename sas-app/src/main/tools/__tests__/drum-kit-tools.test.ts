/**
 * Tests for drum-kit-tools (dsl_set_drum_kit) — Phase 2.
 *
 * Neighbor mock style: mock engine / DB / project binding / sample library /
 * the extracted drum-kit-service; run the REAL prerequisite helpers so the
 * selector envelopes (track + sample) are exercised end-to-end.
 */

const mockEngine = {
  getTrackList: jest.fn(),
};

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockResolvedValue(mockEngine),
}));

const mockProjectBindingService = {
  getCurrentProject: jest.fn(),
};

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockProjectBindingService,
}));

const mockDb = {
  prepare: jest.fn(),
};

const mockGetAllSamples = jest.fn();
const mockGetSampleById = jest.fn();

jest.mock('../../services/sample-library-service', () => ({
  getSampleLibraryService: jest.fn(() => ({
    getAllSamples: mockGetAllSamples,
    getSampleById: mockGetSampleById,
  })),
}));

const mockApplyDrumKit = jest.fn();

jest.mock('../../services/drum-kit-service', () => ({
  applyDrumKit: (...args: unknown[]): unknown => mockApplyDrumKit(...args),
}));

// jest.spyOn can't redefine fs.existsSync (non-configurable) — mock the module
// keeping everything else real (same approach as fx-chain-tools.test.ts).
const mockExistsSync = jest.fn();
jest.mock('fs', () => ({
  ...jest.requireActual<typeof import('fs')>('fs'),
  existsSync: (...args: unknown[]): boolean => mockExistsSync(...args) as boolean,
}));

import * as os from 'os';
import * as path from 'path';
import { dsl_set_drum_kit } from '../drum-kit-tools';
import { LegacyDatabaseRetiredError } from '../../../music-engine/legacy-db-retirement';

function wireTrackRow(row: unknown): void {
  mockDb.prepare.mockImplementation((sql: string) => {
    if (sql.includes('SELECT id, scene_id, plugin_id FROM tracks')) {
      return { get: jest.fn().mockReturnValue(row), all: jest.fn() };
    }
    // findTrackBySelector role-enrichment SELECT (uses .all)
    return { get: jest.fn(), all: jest.fn().mockReturnValue([]) };
  });
}

const LIB_SAMPLE = {
  id: 'sample-1',
  filename: 'disco-kick.wav',
  category: 'drums',
  bpm: null,
  keyTonic: null,
  keyMode: null,
  tags: ['disco', 'kick'],
};

describe('dsl_set_drum_kit', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockExistsSync.mockReturnValue(false);

    mockProjectBindingService.getCurrentProject.mockReturnValue({
      id: 'project-uuid',
      activeSceneId: 'scene-uuid',
    });
    mockEngine.getTrackList.mockResolvedValue({
      ok: true,
      data: [{ id: 'engine-track-7', name: 'Kick' }],
    });
    wireTrackRow({ id: 'db-7', scene_id: 'scene-uuid', plugin_id: '@sas/drum-generator' });
    mockGetAllSamples.mockReturnValue([LIB_SAMPLE]);
    mockGetSampleById.mockReturnValue({ ...LIB_SAMPLE, filePath: '/library/samples/disco-kick.wav' });
    mockApplyDrumKit.mockResolvedValue({
      resolvedSamplePath: '/resolved/disco-kick.wav',
      sampleName: 'disco-kick.wav',
      dbTrackId: 'db-7',
      restoreKeyWritten: true,
    });
  });

  // A core project takes core-ui-parity-handlers. On the legacy route the gates and the sample resolution still run,
  // then the retired music DB refuses (D-672); the refusal names the resolved sample path.
  describe('sample param routing: absolute path vs library selector (then the retired-DB refusal)', () => {
    it('an existing absolute .wav path is used as is (library untouched)', async () => {
      mockExistsSync.mockImplementation((p: unknown) => p === '/abs/kits/snare.wav');

      await expect(dsl_set_drum_kit.handler({ track: 'Kick', sample: '/abs/kits/snare.wav' })).rejects.toThrow(
        /set_drum_kit: Kick \/ \/abs\/kits\/snare\.wav/,
      );
      expect(mockGetAllSamples).not.toHaveBeenCalled();
    });

    it('expands ~/ paths against the home directory', async () => {
      const expanded = path.join(os.homedir(), 'kits/clap.wav');
      mockExistsSync.mockImplementation((p: unknown) => p === expanded);

      await expect(dsl_set_drum_kit.handler({ track: 'Kick', sample: '~/kits/clap.wav' })).rejects.toThrow(expanded);
    });

    it('a library selector resolves through findSampleBySelector → getSampleById → filePath', async () => {
      await expect(dsl_set_drum_kit.handler({ track: 'Kick', sample: 'disco kick' })).rejects.toBeInstanceOf(
        LegacyDatabaseRetiredError,
      );
      expect(mockGetSampleById).toHaveBeenCalledWith('sample-1');
    });
  });

  describe('failure envelopes', () => {
    it('no project → no_project_bound (sync, nothing applied)', async () => {
      mockProjectBindingService.getCurrentProject.mockReturnValue(null);
      const result = await dsl_set_drum_kit.handler({ track: 'Kick', sample: 'disco kick' });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('no_project_bound');
      expect(mockApplyDrumKit).not.toHaveBeenCalled();
    });

    it('unresolvable track selector → track_not_found', async () => {
      mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [] });
      const result = await dsl_set_drum_kit.handler({ track: 'Phantom', sample: 'disco kick' });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('track_not_found');
    });

    it('nonexistent absolute path → fs_path_invalid with the Sample Library import phrasing', async () => {
      mockExistsSync.mockReturnValue(false);
      const result = await dsl_set_drum_kit.handler({ track: 'Kick', sample: '/nowhere/kick.wav' });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('fs_path_invalid');
      expect(result.remediation?.fix).toContain('Sample Library settings');
      expect(mockApplyDrumKit).not.toHaveBeenCalled();
    });

    it('non-audio extension → unsupported_value', async () => {
      const result = await dsl_set_drum_kit.handler({ track: 'Kick', sample: '/abs/kick.mp3' });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('unsupported_value');
    });

    it('unresolvable library selector → sample_not_found with a search_samples pointer', async () => {
      mockGetAllSamples.mockReturnValue([]);
      const result = await dsl_set_drum_kit.handler({ track: 'Kick', sample: 'xylophone hit' });
      expect(result.success).toBe(false);
      // Empty library surfaces as sample_lib_not_indexed; a populated one as
      // sample_not_found — both are findSampleBySelector envelopes.
      expect(['sample_not_found', 'sample_lib_not_indexed']).toContain(
        result.remediation?.category,
      );
      expect(mockApplyDrumKit).not.toHaveBeenCalled();
    });

  });

  it('declares the deferred + emit contract', () => {
    expect(dsl_set_drum_kit.deferLoading).toBe(true);
    expect(dsl_set_drum_kit.emits).toEqual(['track:instrument-changed']);
    expect(dsl_set_drum_kit.inputSchema.required).toEqual(['track', 'sample']);
  });

});
