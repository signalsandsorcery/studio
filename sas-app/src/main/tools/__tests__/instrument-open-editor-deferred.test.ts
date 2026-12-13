/**
 * S-164: `instrument_open_editor` on a frozen track's DORMANT instrument while the main transport
 * plays — the engine refuses the wake (DEFERRED_UNTIL_STOP: a wake would stop the transport). The
 * tool answers calmly (no "Failed to open editor", a deck_busy remediation: stop playback, then
 * again), the user gets one toast naming the plugin, and the chain is asked to wake on stop.
 * Harness from tier-b-nav-preview-tools.test.ts.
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

const mockShowTrackExternalFxEditor = jest.fn();
jest.mock('../../services/track-external-fx-service', () => ({
  showTrackExternalFxEditor: (...a: unknown[]) => mockShowTrackExternalFxEditor(...a),
}));

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { instrument_open_editor } from '../rack-operations';
import { setDeferredWakeNoticeForTests } from '../../services/dormant-wake-deferral';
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

describe('S-164: instrument_open_editor while playing on a dormant instrument', () => {
  let toasts: string[];
  beforeEach(() => {
    toasts = [];
    setDeferredWakeNoticeForTests({ toast: (t) => toasts.push(`${t.title}: ${t.message}`) });
  });
  afterEach(() => setDeferredWakeNoticeForTests(null));

  it('a calm refusal naming the plugin, a deck_busy remediation, one toast, the chain asked to wake on stop', async () => {
    mockEngine.getPluginList.mockResolvedValue({ ok: true, data: [{ name: 'Massive X', index: 0 }] });
    mockEngine.showPluginEditor.mockResolvedValue({ ok: false, error: 'Massive X is dormant', errorCode: 'DEFERRED_UNTIL_STOP' });
    mockEngine.materializeChain.mockResolvedValue({ status: 'materializing', deferred: true });

    const result = await instrument_open_editor.handler({ track: 'Bass' });

    expect(result.success).toBe(false);
    expect(result.error).toBe('deferred_until_stop');
    expect(result.message).toContain('"Massive X" is still unloaded');
    expect(result.message).not.toMatch(/Failed/);
    expect(result.remediation?.category).toBe('deck_busy');
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toContain('"Massive X"');
    expect(mockEngine.materializeChain).toHaveBeenCalledWith('eng-bass');
  });

  it('S-192: the remediation names the COMPOSITION\'s stop (only its transport blocks the wake), with the call', async () => {
    mockEngine.getPluginList.mockResolvedValue({ ok: true, data: [{ name: 'Massive X', index: 0 }] });
    mockEngine.showPluginEditor.mockResolvedValue({ ok: false, error: 'Massive X is dormant', errorCode: 'DEFERRED_UNTIL_STOP' });
    mockEngine.materializeChain.mockResolvedValue({ status: 'materializing', deferred: true });
    const result = await instrument_open_editor.handler({ track: 'Bass' });
    expect(result.remediation?.fix).toMatch(/deck_stop with deckId loop-a, or dsl_stop/);
    expect(result.remediation?.fix).toMatch(/arrangement doesn't block/);
    expect(result.remediation?.mcp).toEqual({ tool: 'deck_stop', args: { deckId: 'loop-a' } });
  });

  it('stopped (no refusal): opens as before, nothing asked', async () => {
    mockEngine.getPluginList.mockResolvedValue({ ok: true, data: [{ name: 'Massive X', index: 0 }] });
    mockEngine.showPluginEditor.mockResolvedValue({ ok: true, data: { success: true } });
    const result = await instrument_open_editor.handler({ track: 'Bass' });
    expect(result.success).toBe(true);
    expect(toasts).toEqual([]);
    expect(mockEngine.materializeChain).not.toHaveBeenCalled();
  });
});
