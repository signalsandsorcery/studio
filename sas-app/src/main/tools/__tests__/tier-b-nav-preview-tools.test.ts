/**
 * @jest-environment node
 *
 * Tier-B "navigation & preview" exclusion flips (2026-07-26):
 *
 *   sample_preview / sample_preview_stop ← PluginHost.previewSample/stopPreview
 *   instrument_open_editor / _close_editor ← show/hideInstrumentEditor
 *   fx_open_editor ← showTrackExternalFxEditor
 *
 * Real in-memory SQLite + REAL selector resolution (findTrackBySelector /
 * findFxBySelector against the mocked engine); engine RPCs, preview quantize,
 * sample library, and the external-FX service mocked.
 */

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
import { sample_preview, sample_preview_stop } from '../sample-tools';
import { instrument_open_editor, instrument_close_editor } from '../rack-operations';
import { fx_open_editor } from '../fx-rack-tools';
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

// ---------------------------------------------------------------------------
// sample_preview / sample_preview_stop
// ---------------------------------------------------------------------------

describe('sample_preview', () => {
  it('resolves a library selector, loads the file, and plays immediately when loop-a is idle', async () => {
    const wav = path.join(tmpDir, 'kick_lofi_90.wav');
    await fs.writeFile(wav, 'RIFF');
    mockGetAllSamples.mockReturnValue([
      { id: 's1', filename: 'kick_lofi_90.wav', category: 'drums', filePath: wav },
    ]);

    const result = await sample_preview.handler({ sample: 'lofi kick' });
    expect(result.success).toBe(true);
    expect(result.changes).toMatchObject({ filename: 'kick_lofi_90.wav', quantized: false });
    // Supersede-then-start sequence, same as the panel ▶.
    expect(mockCancelPending).toHaveBeenCalled();
    expect(mockEngine.previewStopAndReset).toHaveBeenCalled();
    expect(mockEngine.previewLoadFile).toHaveBeenCalledWith(wav);
    expect(mockEngine.previewPlay).toHaveBeenCalled();
    expect(mockDefer).not.toHaveBeenCalled();
    expect(result.nextSteps?.[0].mcp?.tool).toBe('dsl_sample_add');
  });

  it('defers the start to the next bar when loop-a is playing', async () => {
    const wav = path.join(tmpDir, 'kick.wav');
    await fs.writeFile(wav, 'RIFF');
    mockSecondsUntil.mockReturnValue(1.5);

    const result = await sample_preview.handler({ path: wav });
    expect(result.success).toBe(true);
    expect(result.changes).toMatchObject({ quantized: true });
    expect(mockDefer).toHaveBeenCalledWith(1.5, expect.any(Function), expect.any(Function));
    expect(mockEngine.previewPlay).not.toHaveBeenCalled();
  });

  it('requires exactly one of sample= or path=', async () => {
    const neither = await sample_preview.handler({});
    expect(neither.success).toBe(false);
    expect(neither.error).toBe('need sample XOR path');
    const both = await sample_preview.handler({ sample: 'kick', path: '/x.wav' });
    expect(both.success).toBe(false);
  });

  it('missing explicit file → fs_path_invalid remediation, engine untouched', async () => {
    const result = await sample_preview.handler({ path: path.join(tmpDir, 'nope.wav') });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('fs_path_invalid');
    expect(mockEngine.previewLoadFile).not.toHaveBeenCalled();
  });
});

describe('sample_preview_stop', () => {
  it('cancels a pending quantized start and stops the player; always succeeds', async () => {
    const result = await sample_preview_stop.handler({});
    expect(result.success).toBe(true);
    expect(mockCancelPending).toHaveBeenCalled();
    expect(mockEngine.previewStopAndReset).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// instrument editors
// ---------------------------------------------------------------------------

describe('instrument_open_editor / instrument_close_editor', () => {
  it('opens the first non-utility plugin with the third-party reset guard armed', async () => {
    mockEngine.getPluginList.mockResolvedValue({
      ok: true,
      data: [
        { name: 'Volume', index: 0 },
        { name: 'Serum', index: 1 },
      ],
    });
    mockEngine.showPluginEditor.mockResolvedValue({ ok: true, data: { success: true } });

    const result = await instrument_open_editor.handler({ track: 'Bass' });
    expect(result.success).toBe(true);
    expect(result.changes).toMatchObject({ pluginName: 'Serum' });
    // Third-party instrument → guardEditorReset TRUE.
    expect(mockEngine.showPluginEditor).toHaveBeenCalledWith('eng-bass', 1, true);
  });

  it('Surge XT opts out of the reset guard (same rule as the panel)', async () => {
    mockEngine.getPluginList.mockResolvedValue({
      ok: true,
      data: [{ name: 'Surge XT', index: 0 }],
    });
    mockEngine.showPluginEditor.mockResolvedValue({ ok: true, data: { success: true } });
    const result = await instrument_open_editor.handler({ track: 'Bass' });
    expect(result.success).toBe(true);
    expect(mockEngine.showPluginEditor).toHaveBeenCalledWith('eng-bass', 0, false);
  });

  it('no instrument on the rack → remediation pointing at rack_set_instrument', async () => {
    mockEngine.getPluginList.mockResolvedValue({
      ok: true,
      data: [{ name: 'Volume', index: 0 }],
    });
    const result = await instrument_open_editor.handler({ track: 'Bass' });
    expect(result.success).toBe(false);
    expect(result.remediation?.fix).toMatch(/rack_set_instrument/);
    expect(mockEngine.showPluginEditor).not.toHaveBeenCalled();
  });

  it('close is a safe no-op without an instrument and hides when present', async () => {
    mockEngine.getPluginList.mockResolvedValue({ ok: true, data: [{ name: 'Surge XT', index: 0 }] });
    const result = await instrument_close_editor.handler({ track: 'Bass' });
    expect(result.success).toBe(true);
    expect(mockEngine.hidePluginEditor).toHaveBeenCalledWith('eng-bass', 0);
  });
});

// ---------------------------------------------------------------------------
// fx_open_editor
// ---------------------------------------------------------------------------

describe('fx_open_editor', () => {
  it('resolves "the reverb on bass" through the FX resolver and opens that slot', async () => {
    mockEngine.getPluginList.mockResolvedValue({
      ok: true,
      data: [
        { name: 'Surge XT', id: 'inst', index: 0, enabled: true },
        { name: 'TAL-Reverb-4', id: 'rev', index: 1, enabled: true },
      ],
    });
    mockShowTrackExternalFxEditor.mockResolvedValue(undefined);

    const result = await fx_open_editor.handler({ track: 'Bass', fx: 'reverb' });
    expect(result.success).toBe(true);
    expect(result.changes).toMatchObject({ fxName: 'TAL-Reverb-4', fxIndex: 1 });
    expect(mockShowTrackExternalFxEditor).toHaveBeenCalledWith('eng-bass', 1);
  });

  it('maps a service failure to engine_unreachable', async () => {
    mockEngine.getPluginList.mockResolvedValue({
      ok: true,
      data: [{ name: 'TAL-Reverb-4', id: 'rev', index: 0, enabled: true }],
    });
    mockShowTrackExternalFxEditor.mockRejectedValue(new Error('no editor available'));
    const result = await fx_open_editor.handler({ track: 'Bass', fx: 'reverb' });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('engine_unreachable');
    expect(result.error).toBe('no editor available');
  });
});
