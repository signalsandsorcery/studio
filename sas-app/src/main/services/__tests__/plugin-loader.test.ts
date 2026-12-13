/**
 * Plugin Loader Tests
 *
 * Tests plugin discovery, manifest validation, and loading.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// Mock shared paths
jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: jest.fn().mockReturnValue('/mock/userData'),
  // The macOS/Windows layout (`<userData>/plugins`); the Linux XDG data folder is tested in shared/__tests__.
  pluginsDirUnder: (_home: string, userData: string): string => `${userData}/plugins`,
}));

// Mock fs
const mockFs = {
  existsSync: jest.fn(),
  readdirSync: jest.fn(),
  readFileSync: jest.fn(),
  mkdirSync: jest.fn(),
};

jest.mock('fs', () => mockFs);

// Mock PluginRegistry
const mockRegistry = {
  register: jest.fn(),
  activate: jest.fn().mockResolvedValue(undefined as never),
  getActivePlugins: jest.fn().mockReturnValue([]),
};

jest.mock('../plugin-registry', () => ({
  PluginRegistry: {
    getInstance: jest.fn().mockReturnValue(mockRegistry),
  },
}));

// Mock PluginHostImpl
jest.mock('../plugin-host-impl', () => ({
  PluginHostImpl: jest.fn().mockImplementation(() => ({})),
}));

// Mock the enabled-state store so we don't load the native SQLite binding.
jest.mock('../plugin-enabled-store', () => ({
  getPersistedEnabled: jest.fn().mockReturnValue(null),
  setPersistedEnabled: jest.fn(),
}));

import { getPluginsDirectory, discoverPlugins, ensurePluginsDirectory, loadAllPlugins } from '../plugin-loader';

describe('plugin-loader', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('getPluginsDirectory', () => {
    it('should return plugins subdirectory of userData', () => {
      const result = getPluginsDirectory();

      expect(result).toContain('plugins');
      // path.join produces backslashes on win32 — normalize before comparing.
      expect(result.replace(/\\/g, '/')).toContain('/mock/userData');
    });
  });

  describe('ensurePluginsDirectory', () => {
    it('should create plugins directory if it does not exist', () => {
      mockFs.existsSync.mockReturnValue(false);

      ensurePluginsDirectory();

      expect(mockFs.mkdirSync).toHaveBeenCalledWith(
        expect.stringContaining('plugins'),
        { recursive: true }
      );
    });

    it('should not create directory if it already exists', () => {
      mockFs.existsSync.mockReturnValue(true);

      ensurePluginsDirectory();

      expect(mockFs.mkdirSync).not.toHaveBeenCalled();
    });
  });

  describe('discoverPlugins', () => {
    it('should return empty array when plugins directory does not exist', () => {
      mockFs.existsSync.mockReturnValue(false);

      const result = discoverPlugins();

      expect(result).toEqual([]);
    });

    it('should discover non-scoped plugins', () => {
      mockFs.existsSync.mockImplementation((p: unknown) => {
        const pathStr = p as string;
        return pathStr.includes('plugins') || pathStr.includes('plugin.json');
      });

      mockFs.readdirSync.mockImplementation((p: unknown) => {
        const pathStr = p as string;
        if (pathStr.endsWith('plugins')) {
          return [{ name: 'my-plugin', isDirectory: () => true }];
        }
        return [];
      });

      const validManifest = {
        id: 'my-plugin',
        displayName: 'My Plugin',
        version: '1.0.0',
        main: 'index.js',
        generatorType: 'midi',
      };

      mockFs.readFileSync.mockReturnValue(JSON.stringify(validManifest));

      const result = discoverPlugins();

      expect(result).toHaveLength(1);
      expect(result[0].manifest.id).toBe('my-plugin');
    });

    it('should discover scoped plugins', () => {
      mockFs.existsSync.mockImplementation((p: unknown) => {
        const pathStr = p as string;
        return pathStr.includes('plugins') || pathStr.includes('plugin.json');
      });

      mockFs.readdirSync.mockImplementation((p: unknown) => {
        const pathStr = p as string;
        if (pathStr.endsWith('plugins')) {
          return [{ name: '@myorg', isDirectory: () => true }];
        }
        if (pathStr.includes('@myorg')) {
          return [{ name: 'scoped-plugin', isDirectory: () => true }];
        }
        return [];
      });

      const validManifest = {
        id: '@myorg/scoped-plugin',
        displayName: 'Scoped Plugin',
        version: '1.0.0',
        main: 'index.js',
        generatorType: 'audio',
      };

      mockFs.readFileSync.mockReturnValue(JSON.stringify(validManifest));

      const result = discoverPlugins();

      expect(result).toHaveLength(1);
      expect(result[0].manifest.id).toBe('@myorg/scoped-plugin');
    });

    it('should skip entries without plugin.json', () => {
      mockFs.existsSync.mockImplementation((p: unknown) => {
        const pathStr = p as string;
        if (pathStr.endsWith('plugins')) return true;
        return false; // plugin.json doesn't exist
      });

      mockFs.readdirSync.mockReturnValue([
        { name: 'no-manifest', isDirectory: () => true },
      ]);

      const result = discoverPlugins();

      expect(result).toEqual([]);
    });

    it('should skip invalid manifests', () => {
      mockFs.existsSync.mockReturnValue(true);

      mockFs.readdirSync.mockImplementation((p: unknown) => {
        const pathStr = p as string;
        if (pathStr.endsWith('plugins')) {
          return [{ name: 'bad-plugin', isDirectory: () => true }];
        }
        return [];
      });

      // Missing required fields
      mockFs.readFileSync.mockReturnValue(JSON.stringify({ id: '', displayName: '' }));

      const result = discoverPlugins();

      expect(result).toEqual([]);
    });

    it('should skip files (non-directories)', () => {
      mockFs.existsSync.mockReturnValue(true);

      mockFs.readdirSync.mockReturnValue([
        { name: 'readme.txt', isDirectory: () => false },
      ]);

      const result = discoverPlugins();

      expect(result).toEqual([]);
    });
  });

  describe('loadAllPlugins', () => {
    it('should return early when no plugins discovered', async () => {
      mockFs.existsSync.mockReturnValue(false);

      await loadAllPlugins();

      expect(mockRegistry.register).not.toHaveBeenCalled();
    });
  });
});
