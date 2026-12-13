/**
 * Tests for the SDK 3.14.0 plugin data-directory file methods on the
 * scoped-data mixin (plugin-host-mixins/scoped-data.ts):
 *
 * - writePluginFile: writes inside the data dir and returns the absolute
 *   path; creates subdirectories; string and Uint8Array contents; refuses
 *   `..` segments and absolute paths (VALIDATION_ERROR); overwrite semantics
 * - listPluginFiles: [] for a missing dir; correct entries otherwise;
 *   '' / '.' = the data dir itself; traversal refused
 * - openExternalPath: refuses paths outside the data dir (VALIDATION_ERROR),
 *   FILE_NOT_FOUND for an absent file, shell.openPath success, and
 *   ENGINE_ERROR when the OS reports a failure
 *
 * Unlike the sibling capability tests this file runs against the REAL fs in
 * a per-run temp directory (getConsistentUserDataPath is pointed at it): the
 * containment rule is a path-resolution contract, and a mocked fs would only
 * test the mock.
 */

import { describe, it, expect, beforeEach, afterAll, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

// Per-run temp root. `mock` prefix so the hoisted jest.mock factories may
// reference it; they read it lazily (at call time), so hoisting order is
// irrelevant.
const mockTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-plugin-files-'));
const mockOpenPath = jest.fn() as MockFn;

jest.mock('../../../shared/paths', () => ({
  ...jest.requireActual<typeof import('../../../shared/paths')>('../../../shared/paths'),
  getConsistentUserDataPath: jest.fn(() => mockTmpRoot),
}));

jest.mock('electron', () => ({
  safeStorage: { isEncryptionAvailable: jest.fn().mockReturnValue(false) },
  BrowserWindow: { getAllWindows: jest.fn().mockReturnValue([]) },
  dialog: {},
  shell: {
    openExternal: (jest.fn() as MockFn).mockResolvedValue(undefined),
    openPath: (...args: unknown[]) => mockOpenPath(...args),
  },
}));

jest.mock('uuid', () => ({ v4: jest.fn().mockReturnValue('test-uuid') }));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve({})),
  onSharedEngineEvent: jest.fn().mockImplementation(() => () => undefined),
}));

jest.mock('../plugin-preset-service', () => ({
  PluginPresetService: jest.fn().mockImplementation(() => ({})),
}));

jest.mock('../../toast-helper', () => ({ showToast: jest.fn() }));
jest.mock('../metrics-logger', () => ({ logMetricsEvent: jest.fn() }));

// Cuts the llm-service → gateway-client → clerk-oauth → electron-store chain
// (wants a live Electron `app` at import time).
jest.mock('../llm-service', () => ({
  LLMService: {
    getInstance: jest.fn().mockReturnValue({
      isAvailable: jest.fn().mockReturnValue(false),
    }),
  },
}));

// Import after mocks
import { PluginHostImpl } from '../plugin-host-impl';

const PLUGIN_ID = 'test-plugin';

describe('PluginHostImpl plugin data-directory files (SDK 3.14.0)', () => {
  let host: PluginHostImpl;
  let dataDir: string;

  beforeEach(() => {
    jest.clearAllMocks();
    mockOpenPath.mockReset();
    host = new PluginHostImpl(PLUGIN_ID, { maxTracks: 16 });
    dataDir = host.getDataDirectory();
    // Fresh data dir per test.
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.mkdirSync(dataDir, { recursive: true });
  });

  afterAll(() => {
    fs.rmSync(mockTmpRoot, { recursive: true, force: true });
  });

  // =========================================================================
  // writePluginFile
  // =========================================================================

  describe('writePluginFile', () => {
    it('writes inside the data dir and returns the absolute path', async () => {
      const out = await host.writePluginFile('song.svp', '{"a":1}');
      expect(path.isAbsolute(out)).toBe(true);
      expect(out).toBe(path.join(dataDir, 'song.svp'));
      expect(fs.readFileSync(out, 'utf-8')).toBe('{"a":1}');
    });

    it('creates intermediate subdirectories', async () => {
      const out = await host.writePluginFile('exports/2026/take-1.svp', 'x');
      expect(out).toBe(path.join(dataDir, 'exports', '2026', 'take-1.svp'));
      expect(fs.existsSync(out)).toBe(true);
    });

    it('writes Uint8Array contents byte-for-byte', async () => {
      const bytes = new Uint8Array([0, 1, 2, 255]);
      const out = await host.writePluginFile('bin/blob.dat', bytes);
      expect(Array.from(fs.readFileSync(out))).toEqual([0, 1, 2, 255]);
    });

    it('refuses ".." segments, absolute paths and the bare data dir with VALIDATION_ERROR', async () => {
      await expect(host.writePluginFile('../escape.txt', 'x'))
        .rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      await expect(host.writePluginFile('a/../../escape.txt', 'x'))
        .rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      await expect(host.writePluginFile(path.join(mockTmpRoot, 'abs.txt'), 'x'))
        .rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      await expect(host.writePluginFile('', 'x'))
        .rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      // Nothing escaped.
      expect(fs.existsSync(path.join(mockTmpRoot, 'escape.txt'))).toBe(false);
      expect(fs.existsSync(path.join(mockTmpRoot, 'abs.txt'))).toBe(false);
    });

    it('overwrites by default; { overwrite: false } refuses an existing file', async () => {
      const out = await host.writePluginFile('song.svp', 'v1');
      await expect(host.writePluginFile('song.svp', 'v2')).resolves.toBe(out);
      expect(fs.readFileSync(out, 'utf-8')).toBe('v2');

      await expect(host.writePluginFile('song.svp', 'v3', { overwrite: false }))
        .rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(fs.readFileSync(out, 'utf-8')).toBe('v2');

      // overwrite:false on a NEW file is fine.
      await expect(host.writePluginFile('other.svp', 'n', { overwrite: false }))
        .resolves.toBe(path.join(dataDir, 'other.svp'));
    });
  });

  // =========================================================================
  // listPluginFiles
  // =========================================================================

  describe('listPluginFiles', () => {
    it('returns [] for a missing directory', async () => {
      await expect(host.listPluginFiles('nope')).resolves.toEqual([]);
      await expect(host.listPluginFiles('nope/deeper')).resolves.toEqual([]);
    });

    it('lists files and subdirectories non-recursively with correct entries', async () => {
      await host.writePluginFile('exports/b.svp', 'bb');
      await host.writePluginFile('exports/a.svp', 'a');
      await host.writePluginFile('exports/nested/deep.txt', 'd');

      const entries = await host.listPluginFiles('exports');
      expect(entries.map((e) => e.name)).toEqual(['a.svp', 'b.svp', 'nested']);

      expect(entries[0]).toMatchObject({
        name: 'a.svp',
        path: path.join(dataDir, 'exports', 'a.svp'),
        relativePath: 'exports/a.svp',
        size: 1,
        isDirectory: false,
      });
      expect(entries[0]?.mtimeMs).toBeGreaterThan(0);
      expect(entries[1]).toMatchObject({ name: 'b.svp', size: 2, isDirectory: false });
      expect(entries[2]).toMatchObject({
        name: 'nested',
        relativePath: 'exports/nested',
        isDirectory: true,
      });
      // Non-recursive: deep.txt is not surfaced.
      expect(entries.some((e) => e.name === 'deep.txt')).toBe(false);
    });

    it("'' and '.' list the data dir itself", async () => {
      await host.writePluginFile('root.txt', 'r');
      const viaEmpty = await host.listPluginFiles('');
      const viaDot = await host.listPluginFiles('.');
      expect(viaEmpty.map((e) => e.relativePath)).toEqual(['root.txt']);
      expect(viaDot).toEqual(viaEmpty);
    });

    it('refuses traversal and absolute directories with VALIDATION_ERROR', async () => {
      await expect(host.listPluginFiles('..')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      await expect(host.listPluginFiles('x/../..')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      await expect(host.listPluginFiles(mockTmpRoot)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    });
  });

  // =========================================================================
  // openExternalPath
  // =========================================================================

  describe('openExternalPath', () => {
    it('refuses a path outside the data dir with VALIDATION_ERROR (even without ".." segments)', async () => {
      const outside = path.join(mockTmpRoot, 'outside.txt');
      fs.writeFileSync(outside, 'o');
      await expect(host.openExternalPath(outside)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

      // A sibling whose name merely STARTS with the data dir's name.
      const sibling = `${dataDir}-evil`;
      fs.mkdirSync(sibling, { recursive: true });
      await expect(host.openExternalPath(sibling)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

      // Textually under the data dir, resolves outside.
      await expect(host.openExternalPath(path.join(dataDir, '..', 'outside.txt')))
        .rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

      expect(mockOpenPath).not.toHaveBeenCalled();
    });

    it('refuses a relative path with VALIDATION_ERROR', async () => {
      await expect(host.openExternalPath('song.svp')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(mockOpenPath).not.toHaveBeenCalled();
    });

    it('FILE_NOT_FOUND for a missing file inside the data dir', async () => {
      await expect(host.openExternalPath(path.join(dataDir, 'missing.svp')))
        .rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
      expect(mockOpenPath).not.toHaveBeenCalled();
    });

    it('hands an existing file to shell.openPath', async () => {
      mockOpenPath.mockResolvedValueOnce('');
      const out = await host.writePluginFile('song.svp', 'x');
      await expect(host.openExternalPath(out)).resolves.toBeUndefined();
      expect(mockOpenPath).toHaveBeenCalledTimes(1);
      expect(mockOpenPath).toHaveBeenCalledWith(out);
    });

    it('can open the data directory itself (reveal in the file manager)', async () => {
      mockOpenPath.mockResolvedValueOnce('');
      await expect(host.openExternalPath(dataDir)).resolves.toBeUndefined();
      expect(mockOpenPath).toHaveBeenCalledWith(dataDir);
    });

    it('ENGINE_ERROR when shell.openPath reports a failure string', async () => {
      mockOpenPath.mockResolvedValueOnce('No application knows how to open this file');
      const out = await host.writePluginFile('song.svp', 'x');
      await expect(host.openExternalPath(out)).rejects.toMatchObject({
        code: 'ENGINE_ERROR',
        message: expect.stringContaining('No application knows'),
      });
    });
  });
});
