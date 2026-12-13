/**
 * PluginHostImpl.readTextFile (SDK 1.4.0 addition).
 *
 * The instrument-generator plugin uses this to read manifest.json and
 * sibling .txt prompt files from the renderer process — Electron context
 * isolation prevents the renderer from doing `import('fs/promises')`
 * directly, so all FS access has to round-trip through the main process.
 *
 * Contract:
 *   - happy path: returns file contents (utf-8)
 *   - missing file / permission / any read error: returns null (no throw)
 *   - empty absolutePath: throws PluginError('VALIDATION_ERROR') — caller bug
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// ── fs/promises mock — readFile returns content from an in-memory map ──
const fsFiles = new Map<string, string>();
const fsMissing = new Set<string>();
jest.mock('fs/promises', () => ({
  readFile: jest.fn().mockImplementation(async (...args: unknown[]) => {
    const path = args[0] as string;
    if (fsMissing.has(path)) {
      const err = new Error(`ENOENT: ${path}`) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }
    const content = fsFiles.get(path);
    if (content === undefined) {
      const err = new Error(`ENOENT: ${path}`) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }
    return content;
  }),
}));

// Minimal mocks for PluginHostImpl construction (it doesn't touch the
// engine or DB for readTextFile, but the constructor pulls these in).
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve({})),
  onSharedEngineEvent: jest.fn().mockImplementation(() => () => {}),
}));
jest.mock('../llm-service', () => ({
  LLMService: { getInstance: jest.fn().mockReturnValue({ isAvailable: () => true, generate: () => Promise.resolve('') }) },
}));
jest.mock('../../toast-helper', () => ({ showToast: jest.fn() }));
jest.mock('../metrics-logger', () => ({ logMetricsEvent: jest.fn() }));
jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: jest.fn().mockReturnValue('/tmp/test-data'),
}));
jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    isAvailableByName: jest.fn<(name: string) => Promise<boolean>>().mockResolvedValue(true),
    getAvailableInstruments: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    isInstrumentAvailable: jest.fn<() => Promise<boolean>>().mockResolvedValue(false),
    getInstrumentByPluginId: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    getInstrumentByName: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    refresh: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  },
}));
jest.mock('../plugin-preset-service', () => ({
  PluginPresetService: jest.fn().mockImplementation(() => ({
    getPresets: jest.fn().mockReturnValue([]),
    save: jest.fn(),
    delete: jest.fn(),
    getCategories: jest.fn().mockReturnValue([]),
  })),
}));

import { PluginHostImpl } from '../plugin-host-impl';
import { PluginError } from '../../../shared/types/plugin-sdk.types';

describe('PluginHostImpl.readTextFile', () => {
  beforeEach(() => {
    fsFiles.clear();
    fsMissing.clear();
  });

  it('returns file contents on happy path', async () => {
    fsFiles.set('/lib/instruments/plucks/x.txt', 'classical guitar pluck one shot');

    const host = new PluginHostImpl('readtext-test');
    const result = await host.readTextFile('/lib/instruments/plucks/x.txt');
    expect(result).toBe('classical guitar pluck one shot');
  });

  it('returns null for a missing file (no throw)', async () => {
    fsMissing.add('/lib/instruments/plucks/missing.txt');

    const host = new PluginHostImpl('readtext-test');
    const result = await host.readTextFile('/lib/instruments/plucks/missing.txt');
    expect(result).toBeNull();
  });

  it('returns null on any underlying fs error (permission, EACCES, etc.)', async () => {
    // Not in fsFiles + not in fsMissing → mock throws ENOENT-like; same null behavior.
    const host = new PluginHostImpl('readtext-test');
    const result = await host.readTextFile('/some/random/path.json');
    expect(result).toBeNull();
  });

  it('throws VALIDATION_ERROR on empty absolutePath (caller bug)', async () => {
    const host = new PluginHostImpl('readtext-test');
    await expect(host.readTextFile('')).rejects.toThrow(PluginError);
  });

  it('handles JSON content unchanged (caller parses)', async () => {
    const manifest = JSON.stringify({ schema_version: 1, zones: [{ root_midi: 60 }] });
    fsFiles.set('/lib/instruments/plucks/hand-test/manifest.json', manifest);

    const host = new PluginHostImpl('readtext-test');
    const result = await host.readTextFile('/lib/instruments/plucks/hand-test/manifest.json');
    expect(result).toBe(manifest);
    expect(JSON.parse(result!).schema_version).toBe(1);
  });
});
