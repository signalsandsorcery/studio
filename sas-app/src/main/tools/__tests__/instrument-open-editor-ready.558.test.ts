/**
 * #558: instrument_open_editor names a plugin the engine core lists by its bare class id with the scan's display name
 * (its pluginName, its words, and the Surge guard rule).
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import Database from 'better-sqlite3';

let testDb: Database.Database;

const mockEngine = {
  getTrackList: jest.fn(),
  getPluginList: jest.fn(),
  previewStopAndReset: jest.fn(),
  previewLoadFile: jest.fn(),
  previewPlay: jest.fn(),
  deckGetState: jest.fn(),
  showPluginEditor: jest.fn(),
  materializeChain: jest.fn(),
  hidePluginEditor: jest.fn(),
};
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => mockEngine),
}));

const mockProjectBindingService = { getCurrentProject: jest.fn() };
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockProjectBindingService,
}));

const mockGetAllSamples = jest.fn();
jest.mock('../../services/sample-library-service', () => ({
  getSampleLibraryService: () => ({
    getAllSamples: () => mockGetAllSamples(),
    getFilteredSamples: () => [],
  }),
}));

const mockCancelPending = jest.fn();
const mockDefer = jest.fn();
const mockSecondsUntil = jest.fn();
jest.mock('../../services/preview-quantize', () => ({
  cancelPendingPreviewStart: (...a: unknown[]) => mockCancelPending(...a),
  deferPreviewStart: (...a: unknown[]) => mockDefer(...a),
  secondsUntilNextBoundary: (...a: unknown[]) => mockSecondsUntil(...a),
}));

const mockScanName = jest.fn<Promise<string | null>, [string]>();
jest.mock('../../services/core-plugin-hosting', () => ({
  scanNameOfClassId: (id: string) => mockScanName(id),
}));

const mockShowTrackExternalFxEditor = jest.fn();
jest.mock('../../services/track-external-fx-service', () => ({
  showTrackExternalFxEditor: (...a: unknown[]) => mockShowTrackExternalFxEditor(...a),
}));

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { instrument_open_editor } from '../rack-operations';
import { createTestDatabase, seedProject } from '../../../test/helpers/create-test-database';

let tmpDir: string;

beforeEach(async () => {
  jest.clearAllMocks();
  testDb = await createTestDatabase();
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sas-nav-preview-'));
  const project = seedProject(testDb);
  mockProjectBindingService.getCurrentProject.mockReturnValue({
    id: project.id,
    name: project.name,
  });
  mockEngine.getTrackList.mockResolvedValue({
    ok: true,
    data: [{ id: 'eng-bass', name: 'Bass', muted: false, soloed: false }],
  });
  mockEngine.previewStopAndReset.mockResolvedValue({ ok: true });
  mockEngine.previewLoadFile.mockResolvedValue({ ok: true, data: { success: true } });
  mockEngine.previewPlay.mockResolvedValue({ ok: true });
  mockEngine.deckGetState.mockResolvedValue({ ok: true, data: { state: 'stopped' } });
  mockSecondsUntil.mockReturnValue(0);
});

afterEach(async () => {
  testDb.close();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('#558: instrument_open_editor and a class-id-named instrument', () => {
  beforeEach(() => {
    mockScanName.mockReset();
    mockScanName.mockResolvedValue(null);
    mockEngine.showPluginEditor.mockReset();
  });

  it('names a class-id-listed plugin with the scan name: pluginName, and the Surge guard rule (no guard)', async () => {
    const classId = 'abcdef019182faeb566d624153675854';
    mockScanName.mockImplementation(async (id: string) => (id === classId ? 'Surge XT' : null));
    mockEngine.getPluginList.mockResolvedValue({ ok: true, data: [{ name: classId, index: 0 }] });
    mockEngine.showPluginEditor.mockResolvedValue({ ok: true, data: { success: true } });
    const result = await instrument_open_editor.handler({ track: 'Bass' });
    expect(result.success).toBe(true);
    expect((result.changes as { pluginName?: string }).pluginName).toBe('Surge XT');
    expect(result.message).toContain('Surge XT');
    expect(mockEngine.showPluginEditor).toHaveBeenCalledWith('eng-bass', 0, false);
  });
});
