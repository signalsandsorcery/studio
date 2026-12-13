/**
 * Tests for EnginePresetService
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { EnginePresetService } from '../engine-preset-service';

// Mock fs/promises
jest.mock('fs/promises', () => ({
  readFile: jest.fn(),
  readdir: jest.fn(async () => ['Basses-Hi.json', 'Pads-Lo.json'].map(
    (name) => ({ name, isFile: () => true })
  )),
}));
const mockFs = fs as jest.Mocked<typeof fs>;

describe('EnginePresetService', () => {
  let service: EnginePresetService;
  let testBasePath: string;

  // Sample manifest data
  const sampleManifest = {
    plugin: 'Surge XT',
    version: '1.0',
    presets: [
      { name: 'FM Bass 1', category: 'Basses-Hi' },
      { name: 'Sub Bass', category: 'Basses-Hi' },
      { name: 'Analog Bass', category: 'Basses-Hi' },
      { name: 'Soft Pad', category: 'Pads-Lo' },
      { name: 'String Pad', category: 'Pads-Lo' },
    ],
  };

  // Sample category data (base64-encoded states)
  const sampleBassesHi = {
    'FM Bass 1': 'PD94bWwgdmVyc2lvbj0iMS4wIj48UExVR0lOIHN0YXRlPSJ0ZXN0MSIvPjwv',
    'Sub Bass': 'PD94bWwgdmVyc2lvbj0iMS4wIj48UExVR0lOIHN0YXRlPSJ0ZXN0MiIvPjwv',
    'Analog Bass': 'PD94bWwgdmVyc2lvbj0iMS4wIj48UExVR0lOIHN0YXRlPSJ0ZXN0MyIvPjwv',
  };

  const samplePadsLo = {
    'Soft Pad': 'PD94bWwgdmVyc2lvbj0iMS4wIj48UExVR0lOIHN0YXRlPSJwYWQxIi8+PC8v',
    'String Pad': 'PD94bWwgdmVyc2lvbj0iMS4wIj48UExVR0lOIHN0YXRlPSJwYWQyIi8+PC8v',
  };

  beforeEach(() => {
    jest.clearAllMocks();

    testBasePath = '/test/preset/path';
    service = new EnginePresetService(testBasePath);

    // Mock fs.readFile to return appropriate data
    mockFs.readFile.mockImplementation((filePath: any): Promise<any> => {
      const pathStr = typeof filePath === 'string' ? filePath : filePath.toString();

      if (pathStr.endsWith('manifest.json')) {
        return Promise.resolve(JSON.stringify(sampleManifest));
      }
      if (pathStr.endsWith('Basses-Hi.json')) {
        return Promise.resolve(JSON.stringify(sampleBassesHi));
      }
      if (pathStr.endsWith('Pads-Lo.json')) {
        return Promise.resolve(JSON.stringify(samplePadsLo));
      }

      return Promise.reject(new Error(`File not found: ${pathStr}`));
    });
  });

  describe('getCategories', () => {
    it('should return unique categories from manifest', async () => {
      const categories = await service.getCategories();

      expect(categories).toHaveLength(2);
      expect(categories).toContain('Basses-Hi');
      expect(categories).toContain('Pads-Lo');
    });
  });

  describe('getPresetsForCategory', () => {
    it('should return preset names for a category', async () => {
      const presets = await service.getPresetsForCategory('Basses-Hi');

      expect(presets).toHaveLength(3);
      expect(presets).toContain('FM Bass 1');
      expect(presets).toContain('Sub Bass');
      expect(presets).toContain('Analog Bass');
    });

    it('should return empty array for unknown category', async () => {
      const presets = await service.getPresetsForCategory('Unknown');

      expect(presets).toHaveLength(0);
    });
  });

  describe('getPreset', () => {
    it('should return preset info with state', async () => {
      const preset = await service.getPreset('Basses-Hi', 'FM Bass 1');

      expect(preset).not.toBeNull();
      expect(preset?.name).toBe('FM Bass 1');
      expect(preset?.category).toBe('Basses-Hi');
      expect(preset?.state).toBe(sampleBassesHi['FM Bass 1']);
    });

    it('should return null for unknown preset', async () => {
      const preset = await service.getPreset('Basses-Hi', 'Unknown Preset');

      expect(preset).toBeNull();
    });
  });

  describe('getRandomPreset', () => {
    it('should return a random preset from category', async () => {
      const preset = await service.getRandomPreset('Basses-Hi');

      expect(preset).not.toBeNull();
      expect(preset?.category).toBe('Basses-Hi');
      expect(['FM Bass 1', 'Sub Bass', 'Analog Bass']).toContain(preset?.name);
    });

    it('should exclude specified preset', async () => {
      // Run multiple times to verify exclusion works
      for (let i = 0; i < 10; i++) {
        const preset = await service.getRandomPreset('Basses-Hi', 'FM Bass 1');

        expect(preset).not.toBeNull();
        // Should never return the excluded preset (unless it's the only one)
        expect(['Sub Bass', 'Analog Bass']).toContain(preset?.name);
      }
    });

    it('should return null for empty category', async () => {
      const preset = await service.getRandomPreset('Unknown');

      expect(preset).toBeNull();
    });
  });

  describe('caching', () => {
    it('should cache manifest after first load', async () => {
      await service.getCategories();
      await service.getCategories();

      // Should only read manifest once
      const manifestReads = mockFs.readFile.mock.calls.filter(
        (call) => call[0].toString().includes('manifest.json')
      );
      expect(manifestReads).toHaveLength(1);
    });

    it('should cache category data after first load', async () => {
      await service.getPreset('Basses-Hi', 'FM Bass 1');
      await service.getPreset('Basses-Hi', 'Sub Bass');

      // Should only read category file once
      const categoryReads = mockFs.readFile.mock.calls.filter(
        (call) => call[0].toString().includes('Basses-Hi.json')
      );
      expect(categoryReads).toHaveLength(1);
    });

    it('should clear cache when clearCache is called', async () => {
      await service.getCategories();
      service.clearCache();
      await service.getCategories();

      // Should read manifest twice after cache clear
      const manifestReads = mockFs.readFile.mock.calls.filter(
        (call) => call[0].toString().includes('manifest.json')
      );
      expect(manifestReads).toHaveLength(2);
    });
  });

  describe('verifySetup', () => {
    it('should return valid when all files exist', async () => {
      const result = await service.verifySetup();

      expect(result.valid).toBe(true);
      expect(result.missing).toHaveLength(0);
    });

    it('should report missing category files', async () => {
      mockFs.readFile.mockImplementation((filePath: any): Promise<any> => {
        const pathStr = filePath.toString();

        if (pathStr.endsWith('manifest.json')) {
          return Promise.resolve(JSON.stringify(sampleManifest));
        }
        if (pathStr.endsWith('Basses-Hi.json')) {
          return Promise.resolve(JSON.stringify(sampleBassesHi));
        }
        // Pads-Lo.json is "missing"
        return Promise.reject(new Error(`File not found: ${pathStr}`));
      });

      // Clear cache to force reload
      service.clearCache();

      const result = await service.verifySetup();

      expect(result.valid).toBe(false);
      expect(result.missing).toContain('Pads-Lo.json');
    });
  });

  describe('getStats', () => {
    it('should return preset counts per category', async () => {
      const stats = await service.getStats();

      expect(stats['Basses-Hi']).toBe(3);
      expect(stats['Pads-Lo']).toBe(2);
    });
  });

  describe('integration with preset state format', () => {
    it('should return base64-encoded state ready for sas-audio-engine', async () => {
      const preset = await service.getPreset('Basses-Hi', 'FM Bass 1');

      expect(preset?.state).toBeDefined();

      // Verify it's valid base64
      const decoded = Buffer.from(preset!.state, 'base64').toString('utf-8');
      expect(decoded).toContain('xml');
      expect(decoded).toContain('PLUGIN');
    });
  });
});
