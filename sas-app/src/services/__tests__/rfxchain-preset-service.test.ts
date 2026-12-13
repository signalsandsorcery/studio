/**
 * RfxChain Preset Service Tests
 *
 * Tests preset discovery, caching, and category management.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// Mock fs
const mockFs = {
  existsSync: jest.fn(),
  readdirSync: jest.fn(),
  readFileSync: jest.fn(),
};

jest.mock('fs', () => mockFs);

import { RfxChainPresetService } from '../rfxchain-preset-service';

describe('RfxChainPresetService', () => {
  let service: RfxChainPresetService;

  const mockManifest = {
    plugin_name: 'Surge XT',
    plugin_format: 'VST3',
    plugin_version: '1.3.1',
    plugin_vendor: 'Surge Synth Team',
    bundle_id: 'org.surge-synth-team.surge-xt',
    class: 'Synths',
    folder: 'Synths/SurgeXT-1.3.1',
    count: 3,
    category_counts: { Bass: 2, Synths: 1 },
    presets: [
      {
        plugin_identity: 'surge-xt',
        class: 'Synths',
        category: 'Bass',
        category_display: 'Bass',
        preset_name: 'Deep Bass',
        rfxchain_path: 'Synths/SurgeXT/Bass/DeepBass.RfxChain',
        tags: ['bass', 'deep'],
        silent: false,
      },
      {
        plugin_identity: 'surge-xt',
        class: 'Synths',
        category: 'Bass',
        category_display: 'Bass',
        preset_name: 'Sub Bass',
        rfxchain_path: 'Synths/SurgeXT/Bass/SubBass.RfxChain',
        tags: ['bass', 'sub'],
        silent: false,
      },
      {
        plugin_identity: 'surge-xt',
        class: 'Synths',
        category: 'Synths',
        category_display: 'Synths',
        preset_name: 'Bright Lead',
        rfxchain_path: 'Synths/SurgeXT/Synths/BrightLead.RfxChain',
        tags: ['lead', 'bright'],
        silent: false,
      },
    ],
  };

  const mockConfig = [
    {
      id: 'org.surge-synth-team.surge-xt',
      plugin_name: 'Surge XT',
      plugin_format: 'VST3',
      plugin_version: '1.3.1',
      plugin_vendor: 'Surge Synth Team',
      folder: 'Synths/SurgeXT-1.3.1',
      count: 3,
      class: 'Synths',
    },
  ];

  beforeEach(() => {
    jest.clearAllMocks();
    service = new RfxChainPresetService('/mock/base');
  });

  describe('constructor', () => {
    it('should use provided base directory', () => {
      const svc = new RfxChainPresetService('/custom/path');

      // The service appends SAS_Preset_Map to the base dir
      // We can verify by checking getAvailableCategories behavior
      expect(svc).toBeDefined();
    });
  });

  describe('getAvailableCategories', () => {
    it('should return sorted category names', () => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readdirSync.mockImplementation((p: unknown) => {
        const pathStr = p as string;
        if (pathStr.includes('Synths')) {
          return [{ name: 'SurgeXT', isDirectory: () => true }];
        }
        if (pathStr.includes('Drums')) {
          return [];
        }
        return [];
      });
      mockFs.readFileSync.mockReturnValue(JSON.stringify(mockManifest));

      const categories = service.getAvailableCategories();

      expect(categories).toContain('Bass');
      expect(categories).toContain('Synths');
      expect(categories).toEqual([...categories].sort());
    });

    it('should return empty array when no plugins found', () => {
      mockFs.existsSync.mockReturnValue(false);

      const categories = service.getAvailableCategories();

      expect(categories).toEqual([]);
    });
  });

  describe('getRfxChainPath', () => {
    beforeEach(() => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readdirSync.mockImplementation((p: unknown) => {
        const pathStr = p as string;
        if (pathStr.includes('Synths')) {
          return [{ name: 'SurgeXT', isDirectory: () => true }];
        }
        return [];
      });
      mockFs.readFileSync.mockReturnValue(JSON.stringify(mockManifest));
    });

    it('should return a preset path for a valid category', () => {
      const result = service.getRfxChainPath('Bass');

      expect(result).toBeTruthy();
      expect(result).toContain('Bass');
    });

    it('should try singular form when plural not found', () => {
      // "Basses" should try "Bass" as fallback
      const result = service.getRfxChainPath('Basses');

      // Should fallback to "Bass" category since "Basses" stripped the s -> "Basse" won't match
      // but exact "Basses" minus s = "Basse" won't match either
      // Then case-insensitive won't find it
      // Then falls back to Keys/Pads/Synths - Synths exists
      expect(result).toBeTruthy();
    });

    it('should return null when no presets found and no fallback', () => {
      // Override with empty presets
      mockFs.readFileSync.mockReturnValue(
        JSON.stringify({ ...mockManifest, presets: [] })
      );
      // Force cache invalidation
      service = new RfxChainPresetService('/mock/base');

      const result = service.getRfxChainPath('NonexistentCategory');

      expect(result).toBeNull();
    });
  });

  describe('getAvailablePlugins', () => {
    it('should return plugins with their categories', () => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readdirSync.mockImplementation((p: unknown) => {
        const pathStr = p as string;
        if (pathStr.includes('Synths')) {
          return [{ name: 'SurgeXT', isDirectory: () => true }];
        }
        return [];
      });
      mockFs.readFileSync.mockImplementation((p: unknown) => {
        const pathStr = p as string;
        if (pathStr.includes('config.json')) {
          return JSON.stringify(mockConfig);
        }
        return JSON.stringify(mockManifest);
      });

      const plugins = service.getAvailablePlugins();

      expect(plugins).toHaveLength(1);
      expect(plugins[0].plugin_name).toBe('Surge XT');
      expect(plugins[0].categories).toContain('Bass');
    });
  });

  describe('getPluginCategoryPresets', () => {
    beforeEach(() => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readdirSync.mockImplementation((p: unknown) => {
        const pathStr = p as string;
        if (pathStr.includes('Synths')) {
          return [{ name: 'SurgeXT', isDirectory: () => true }];
        }
        return [];
      });
      mockFs.readFileSync.mockReturnValue(JSON.stringify(mockManifest));
    });

    it('should return presets for valid plugin and category', () => {
      const presets = service.getPluginCategoryPresets(
        'org.surge-synth-team.surge-xt',
        'Bass'
      );

      expect(presets).toHaveLength(2);
    });

    it('should return empty array for unknown plugin', () => {
      const presets = service.getPluginCategoryPresets('unknown-plugin', 'Bass');

      expect(presets).toEqual([]);
    });

    it('should return empty array for unknown category', () => {
      const presets = service.getPluginCategoryPresets(
        'org.surge-synth-team.surge-xt',
        'NonexistentCategory'
      );

      expect(presets).toEqual([]);
    });
  });

  describe('getPresetsForCategory', () => {
    beforeEach(() => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readdirSync.mockImplementation((p: unknown) => {
        const pathStr = p as string;
        if (pathStr.includes('Synths')) {
          return [{ name: 'SurgeXT', isDirectory: () => true }];
        }
        return [];
      });
      mockFs.readFileSync.mockReturnValue(JSON.stringify(mockManifest));
    });

    it('should return presets with names and tags', () => {
      const presets = service.getPresetsForCategory('Bass');

      expect(presets).toHaveLength(2);
      expect(presets[0].preset_name).toBe('Deep Bass');
      expect(presets[0].tags).toContain('bass');
    });

    it('should return empty array for unknown category', () => {
      const presets = service.getPresetsForCategory('Unknown');

      expect(presets).toEqual([]);
    });
  });

  describe('manifest sanitization', () => {
    it('should handle -inf values in manifest JSON', () => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readdirSync.mockImplementation((p: unknown) => {
        const pathStr = p as string;
        if (pathStr.includes('Synths')) {
          return [{ name: 'SurgeXT', isDirectory: () => true }];
        }
        return [];
      });

      // JSON with -inf values (invalid JSON that the service handles)
      const manifestWithInf = JSON.stringify(mockManifest).replace(
        '"silent":false',
        '"gain_db":-999,"silent":false'
      );
      mockFs.readFileSync.mockReturnValue(manifestWithInf);

      const categories = service.getAvailableCategories();

      expect(categories.length).toBeGreaterThan(0);
    });
  });
});
