/**
 * user-sample-tools (Phase 5) — agent twins of the user-samples:* handlers.
 *
 * Covers: consent ordering (consent BEFORE any disk touch) + denied
 * envelopes, scan→import payload pass-through, usage→remove nextSteps
 * chaining, irreversible flags, and the kind→stock-packId mapping of
 * disable-factory.
 */

import os from 'os';
import path from 'path';

const mockRequireConsent = jest.fn<any>();
jest.mock('../../services/agent-consent', () => ({
  requireConsent: (...args: unknown[]) => mockRequireConsent(...args),
}));

const mockScanSource = jest.fn<any>();
const mockCommitImport = jest.fn<any>();
jest.mock('../../services/user-sample-import-service', () => ({
  UserSampleImportService: {
    scanSource: (...args: unknown[]) => mockScanSource(...args),
    commitImport: (...args: unknown[]) => mockCommitImport(...args),
  },
}));

const mockListPacks = jest.fn<any>();
const mockRemovePack = jest.fn<any>();
const mockPutBack = jest.fn<any>();
const mockPurge = jest.fn<any>();
jest.mock('../../services/user-sample-library-service', () => ({
  UserSampleLibraryService: {
    listPacks: (...args: unknown[]) => mockListPacks(...args),
    removePack: (...args: unknown[]) => mockRemovePack(...args),
    listRemoved: async () => [{ packId: 'gone', kind: 'loops' }],
    putBack: (...args: unknown[]) => mockPutBack(...args),
    purgeRemoved: (...args: unknown[]) => mockPurge(...args),
  },
}));

const mockCheckUsage = jest.fn<any>();
jest.mock('../../services/user-sample-usage-service', () => ({
  UserSampleUsageService: {
    checkUsage: (...args: unknown[]) => mockCheckUsage(...args),
  },
}));

const mockDisableStockPack = jest.fn<any>();
const mockEnableStockPack = jest.fn<any>();
jest.mock('../../services/pack-download-service', () => ({
  PackDownloadService: {
    disableStockPack: (...args: unknown[]) => mockDisableStockPack(...args),
    enableStockPack: (...args: unknown[]) => mockEnableStockPack(...args),
  },
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  user_sample_scan,
  user_sample_import,
  user_sample_list,
  user_sample_usage,
  user_sample_remove,
  user_sample_disable_factory,
  user_sample_enable_factory,
  user_sample_purge_removed,
  user_sample_put_back,
  userSampleTools,
} from '../user-sample-tools';

const SCAN_RESULT = {
  scanId: 'scan-1',
  kind: 'drums',
  sourcePath: '/abs/pack',
  groups: [
    {
      sourceFolder: 'Kicks',
      folderName: 'Kicks',
      suggestedRole: 'kicks',
      suggestionSource: 'alias',
      fileCount: 12,
      totalBytes: 1024,
      duplicateCount: 0,
      exampleFilenames: ['Kick_01.wav'],
    },
  ],
  validTargets: ['kicks', 'snares'],
  totalImportableFiles: 12,
  totalImportableBytes: 1024,
  skipped: { nonWavAudio: 2, nonWavFormats: ['aiff'], other: 1 },
  suggestedPackName: 'My Pack',
};

beforeEach(() => {
  jest.clearAllMocks();
  mockRequireConsent.mockResolvedValue({ approved: true });
  mockScanSource.mockResolvedValue(SCAN_RESULT);
  mockCommitImport.mockResolvedValue({
    success: true,
    packId: 'user-drums-my-pack',
    slug: 'my-pack',
    displayName: 'My Pack',
    importedFiles: 12,
    skippedDuplicates: 0,
  });
  mockListPacks.mockResolvedValue([
    { packId: 'user-drums-my-pack', kind: 'drums', displayName: 'My Pack', rootPath: '/r', fileCount: 12 },
  ]);
  mockRemovePack.mockResolvedValue({ success: true });
  mockCheckUsage.mockResolvedValue({
    packId: 'user-drums-my-pack',
    referencingTrackCount: 3,
    currentlyArmedCount: 1,
    projectCount: 2,
    projects: [],
  });
  mockDisableStockPack.mockResolvedValue({ success: true, movedTo: '/packs/drums-backup' });
});

describe('registration metadata', () => {
  it('exports all eight tools, project-scoped and deferred', () => {
    // 7th/8th: user_sample_backup / user_sample_restore (Tier-B flip —
    // explicit-path twins of the Settings backup/restore dialogs).
    expect(userSampleTools.map((t) => t.name)).toEqual([
      'user_sample_scan',
      'user_sample_import',
      'user_sample_list',
      'user_sample_usage',
      'user_sample_remove',
      'user_sample_put_back',
      'user_sample_purge_removed',
      'user_sample_disable_factory',
      'user_sample_enable_factory',
      'user_sample_backup',
      'user_sample_restore',
    ]);
    for (const tool of userSampleTools) {
      expect(tool.scope).toBe('project');
      expect(tool.deferLoading).toBe(true);
    }
  });

  it('flags exactly remove + disable_factory as irreversible', () => {
    expect(user_sample_remove.irreversible).toBe(true);
    expect(user_sample_disable_factory.irreversible).toBe(true);
    expect(user_sample_scan.irreversible).toBeUndefined();
    expect(user_sample_import.irreversible).toBeUndefined();
    expect(user_sample_list.irreversible).toBeUndefined();
    expect(user_sample_usage.irreversible).toBeUndefined();
  });
});

it('user_sample_disable_factory sets no loop library aside', async () => {
  const result = await user_sample_disable_factory.handler({ kind: 'loops' });
  expect(result).toMatchObject({ success: false, error: 'unsupported_value', changes: { validKinds: ['drums', 'instruments'] } });
});

describe('user_sample_scan', () => {
  it('asks for consent BEFORE scanning and passes the resolved path + kind', async () => {
    const result = await user_sample_scan.handler({ sourcePath: '~/Packs/909', kind: 'drums' });
    expect(result.success).toBe(true);

    const expectedPath = path.join(os.homedir(), 'Packs/909');
    expect(mockScanSource).toHaveBeenCalledWith(expectedPath, 'drums');
    expect(mockRequireConsent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'Scan folder for samples',
        details: expect.objectContaining({ path: expectedPath, kind: 'drums' }),
      }),
    );
    // Ordering: the consent prompt fires before the service touches disk.
    expect(mockRequireConsent.mock.invocationCallOrder[0]).toBeLessThan(
      mockScanSource.mock.invocationCallOrder[0],
    );
    expect(result.changes).toMatchObject({
      scanId: 'scan-1',
      validTargets: ['kicks', 'snares'],
      totalImportableFiles: 12,
    });
    expect(result.nextSteps?.[0]?.mcp?.tool).toBe('user_sample_import');
  });

  it('returns the consent_denied envelope and never scans when the user cancels', async () => {
    mockRequireConsent.mockResolvedValue({ approved: false });
    const result = await user_sample_scan.handler({ sourcePath: '/some/dir', kind: 'drums' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('consent_denied');
    expect(mockScanSource).not.toHaveBeenCalled();
  });

  it('rejects an invalid kind with unsupported_value before consent', async () => {
    const result = await user_sample_scan.handler({ sourcePath: '/some/dir', kind: 'pads' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('unsupported_value');
    expect(result.remediation?.category).toBe('unsupported_value');
    expect(mockRequireConsent).not.toHaveBeenCalled();
    expect(mockScanSource).not.toHaveBeenCalled();
  });
});

describe('user_sample_import', () => {
  const IMPORT_PARAMS = {
    scanId: 'scan-1',
    packName: 'My Pack',
    folderRoles: { Kicks: 'kicks' },
    skipDuplicates: false,
    analyzePitch: true,
  };

  it('passes the commit payload through verbatim (handler-payload mirror) after consent', async () => {
    const result = await user_sample_import.handler({ ...IMPORT_PARAMS });
    expect(result.success).toBe(true);
    expect(mockCommitImport).toHaveBeenCalledWith({
      scanId: 'scan-1',
      packName: 'My Pack',
      folderRoles: { Kicks: 'kicks' },
      skipDuplicates: false,
      analyzePitch: true,
    });
    expect(mockRequireConsent.mock.invocationCallOrder[0]).toBeLessThan(
      mockCommitImport.mock.invocationCallOrder[0],
    );
    expect(mockRequireConsent).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'Import samples into library', destructive: true }),
    );
    expect(result.changes).toMatchObject({ packId: 'user-drums-my-pack', importedFiles: 12 });
    expect(result.events?.[0]).toMatchObject({
      type: 'pack:installed',
      payload: { packId: 'user-drums-my-pack' },
    });
    const nextTools = result.nextSteps?.map((s) => s.mcp?.tool);
    expect(nextTools).toEqual(['user_sample_list', 'dsl_set_drum_kit']);
  });

  it('defaults skipDuplicates to true when omitted', async () => {
    await user_sample_import.handler({
      scanId: 'scan-1',
      packName: 'My Pack',
      folderRoles: { Kicks: 'kicks' },
    });
    expect(mockCommitImport).toHaveBeenCalledWith(
      expect.objectContaining({ skipDuplicates: true }),
    );
  });

  it('returns consent_denied and never commits when the user cancels', async () => {
    mockRequireConsent.mockResolvedValue({ approved: false });
    const result = await user_sample_import.handler({ ...IMPORT_PARAMS });
    expect(result.success).toBe(false);
    expect(result.error).toBe('consent_denied');
    expect(mockCommitImport).not.toHaveBeenCalled();
  });

  it('fails validation without a non-empty folderRoles map (points back at user_sample_scan)', async () => {
    const result = await user_sample_import.handler({
      scanId: 'scan-1',
      packName: 'My Pack',
      folderRoles: {},
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe('validation_failed');
    expect(result.remediation?.mcp?.tool).toBe('user_sample_scan');
    expect(mockRequireConsent).not.toHaveBeenCalled();
  });

  it('suggests a re-scan when the scan cache expired', async () => {
    mockCommitImport.mockResolvedValue({
      success: false,
      error: 'Scan expired — please re-scan the folder and try again.',
    });
    const result = await user_sample_import.handler({ ...IMPORT_PARAMS });
    expect(result.success).toBe(false);
    expect(result.suggestion).toMatch(/re-run user_sample_scan/i);
  });
});

describe('user_sample_list', () => {
  it('lists packs, forwarding the optional kind filter', async () => {
    const result = await user_sample_list.handler({ kind: 'drums' });
    expect(result.success).toBe(true);
    expect(mockListPacks).toHaveBeenCalledWith('drums');
    expect(result.changes).toMatchObject({ count: 1 });
  });

  it('lists both kinds when kind is omitted and needs no consent', async () => {
    const result = await user_sample_list.handler({});
    expect(result.success).toBe(true);
    expect(mockListPacks).toHaveBeenCalledWith(undefined);
    expect(mockRequireConsent).not.toHaveBeenCalled();
  });

  it('rejects an invalid kind', async () => {
    const result = await user_sample_list.handler({ kind: 'vibes' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('unsupported_value');
  });
});

describe('user_sample_usage', () => {
  it('reports usage and chains nextSteps → user_sample_remove with the packId', async () => {
    const result = await user_sample_usage.handler({ packId: 'user-drums-my-pack' });
    expect(result.success).toBe(true);
    expect(mockCheckUsage).toHaveBeenCalledWith('user-drums-my-pack');
    expect(result.changes).toMatchObject({
      usage: expect.objectContaining({ referencingTrackCount: 3, currentlyArmedCount: 1 }),
    });
    expect(result.nextSteps?.[0]).toMatchObject({
      mcp: { tool: 'user_sample_remove', args: { packId: 'user-drums-my-pack' } },
      // Armed tracks exist → removal is demoted to a secondary suggestion.
      priority: 'secondary',
    });
  });

  it('requires a packId', async () => {
    const result = await user_sample_usage.handler({});
    expect(result.success).toBe(false);
    expect(result.suggestion).toMatch(/user_sample_list/);
  });
});

describe('user_sample_remove', () => {
  it('removes the pack and emits pack:removed', async () => {
    const result = await user_sample_remove.handler({ packId: 'user-drums-my-pack' });
    expect(result.success).toBe(true);
    expect(mockRemovePack).toHaveBeenCalledWith('user-drums-my-pack');
    expect(result.events?.[0]).toMatchObject({
      type: 'pack:removed',
      payload: { packId: 'user-drums-my-pack' },
    });
  });

  it('maps an unknown packId to an unsupported_value remediation pointing at user_sample_list', async () => {
    mockRemovePack.mockResolvedValue({ success: false, error: 'No imported pack with id nope' });
    const result = await user_sample_remove.handler({ packId: 'nope' });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('unsupported_value');
    expect(result.remediation?.mcp?.tool).toBe('user_sample_list');
  });

  it('tells the agent that a removal is final and that no project loses a sound by it', () => {
    expect(user_sample_remove.description).toMatch(/set aside, not deleted.*Projects keep their own copy/);
  });
});

describe('what was removed', () => {
  it('is listed by kind, and is put back by its id', async () => {
    expect((await user_sample_list.handler({ kind: 'loops' })).changes).toMatchObject({ removed: [{ packId: 'gone' }] });
    expect((await user_sample_list.handler({ kind: 'drums' })).changes).toMatchObject({ removed: [] });
    mockPutBack.mockResolvedValueOnce({ success: true, displayName: 'Gone' });
    expect(await user_sample_put_back.handler({ packId: 'gone' })).toMatchObject({
      success: true, events: [{ type: 'pack:installed', payload: { packId: 'gone' } }],
    });
    mockPutBack.mockResolvedValueOnce({ success: false, error: 'No removed pack with id x' });
    expect(await user_sample_put_back.handler({ packId: 'x' })).toMatchObject({ success: false, suggestion: expect.stringContaining('user_sample_list') });
  });

  it('is deleted for good only when asked, with a real number of days', async () => {
    expect(user_sample_purge_removed.irreversible).toBe(true);
    for (const olderThanDays of ['7', -1, NaN]) expect(await user_sample_purge_removed.handler({ olderThanDays })).toMatchObject({ success: false });
    expect(mockPurge).not.toHaveBeenCalled();
    mockPurge.mockResolvedValueOnce({ purged: 1, failed: [{ name: 'a~1', error: 'busy' }] });
    expect(await user_sample_purge_removed.handler({ olderThanDays: 7 })).toMatchObject({ success: false, changes: { purged: 1 } });
    expect(mockPurge).toHaveBeenCalledWith(7);
  });
});

it('user_sample_enable_factory brings back what was set aside, and says when nothing was', async () => {
  mockEnableStockPack.mockResolvedValueOnce({ success: true, restoredFrom: '/p/drums-backup' });
  expect(await user_sample_enable_factory.handler({ kind: 'drums' })).toMatchObject({
    success: true, message: expect.stringContaining('restart'), events: [{ type: 'pack:installed', payload: { packId: 'sas-drum-pack' } }],
  });
  expect(mockEnableStockPack).toHaveBeenCalledWith('sas-drum-pack');
  mockEnableStockPack.mockResolvedValueOnce({ success: true, nothingToRestore: true });
  expect((await user_sample_enable_factory.handler({ kind: 'instruments' })).events).toEqual([]);
  expect(await user_sample_enable_factory.handler({ kind: 'loops' })).toMatchObject({ success: false });
});

describe('user_sample_disable_factory', () => {
  it('maps kind → stock packId exactly like the IPC handler and emits pack:removed', async () => {
    const drums = await user_sample_disable_factory.handler({ kind: 'drums' });
    expect(drums.success).toBe(true);
    expect(mockDisableStockPack).toHaveBeenCalledWith('sas-drum-pack');
    expect(drums.events?.[0]).toMatchObject({
      type: 'pack:removed',
      payload: { packId: 'sas-drum-pack' },
    });

    await user_sample_disable_factory.handler({ kind: 'instruments' });
    expect(mockDisableStockPack).toHaveBeenLastCalledWith('sas-instrument-pack');
  });

  it('treats already-disabled as success (idempotent)', async () => {
    mockDisableStockPack.mockResolvedValue({ success: true, alreadyDisabled: true });
    const result = await user_sample_disable_factory.handler({ kind: 'drums' });
    expect(result.success).toBe(true);
    expect(result.changes).toMatchObject({ alreadyDisabled: true });
  });

  it('warns about silent projects in its description', () => {
    expect(user_sample_disable_factory.description).toMatch(/go silent/i);
  });
});
