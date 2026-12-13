/**
 * Tests for PluginRegistry version compatibility checking
 *
 * Verifies:
 * - Plugins with compatible SDK versions activate successfully
 * - Plugins requiring newer SDK are marked 'incompatible'
 * - Plugins without minHostVersion always activate
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import type {
  GeneratorPlugin,
  PluginHost,
  PluginManifest,
  PluginUIProps,
  PluginSettingsSchema,
  MusicalContext,
} from '../../../shared/types/plugin-sdk.types';
import type { ComponentType } from 'react';

// Mock the sdk-version module to control the version during tests
jest.mock('../../../shared/constants/sdk-version', () => ({
  PLUGIN_SDK_VERSION: '1.0.0',
}));

import { PluginRegistry } from '../plugin-registry';

// Helper: create a minimal plugin
function createMockPlugin(id: string, minHostVersion?: string): GeneratorPlugin {
  return {
    id,
    displayName: `Test Plugin ${id}`,
    version: '1.0.0',
    description: 'Test plugin',
    generatorType: 'midi',
    minHostVersion,
    activate: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    deactivate: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    getUIComponent: jest.fn().mockReturnValue(null) as unknown as () => ComponentType<PluginUIProps>,
    getSettingsSchema: jest.fn().mockReturnValue(null) as unknown as () => PluginSettingsSchema | null,
  };
}

function createMockManifest(id: string, minHostVersion?: string): PluginManifest {
  return {
    id,
    displayName: `Test Plugin ${id}`,
    version: '1.0.0',
    description: 'Test plugin',
    generatorType: 'midi',
    main: 'index.js',
    minHostVersion,
  };
}

// Minimal mock host
const mockHost: PluginHost = {
  createTrack: jest.fn(),
  deleteTrack: jest.fn(),
  getPluginTracks: jest.fn(),
  getTrackInfo: jest.fn(),
  setTrackMute: jest.fn(),
  setTrackVolume: jest.fn(),
  setTrackPan: jest.fn(),
  setTrackName: jest.fn(),
  writeMidiClip: jest.fn(),
  clearMidi: jest.fn(),
  postProcessMidi: jest.fn(),
  writeAudioClip: jest.fn(),
  loadSynthPlugin: jest.fn(),
  setPluginState: jest.fn(),
  getPluginState: jest.fn(),
  getTrackPlugins: jest.fn(),
  removePlugin: jest.fn(),
  isPluginAvailable: jest.fn(),
  getGenerationContext: jest.fn(),
  getMusicalContext: jest.fn(),
  getActiveSceneId: jest.fn(),
  getSceneList: jest.fn(),
  onTransportEvent: jest.fn(),
  onDeckBoundary: jest.fn(),
  onSceneChange: jest.fn(),
  getTransportState: jest.fn(),
  generateWithLLM: jest.fn(),
  isLLMAvailable: jest.fn(),
  getPresetCategories: jest.fn(),
  getRandomPreset: jest.fn(),
  getPresetByName: jest.fn(),
  classifyPresetCategory: jest.fn(),
  getDataDirectory: jest.fn(),
  settings: {
    get: jest.fn(),
    set: jest.fn(),
    getAll: jest.fn(),
    onChange: jest.fn(),
  },
  getSceneData: jest.fn(),
  setSceneData: jest.fn(),
  getAllSceneData: jest.fn(),
  deleteSceneData: jest.fn(),
  getProjectData: jest.fn(),
  setProjectData: jest.fn(),
  showToast: jest.fn(),
  setProgress: jest.fn(),
  setStatusMessage: jest.fn(),
  confirmAction: jest.fn(),
} as unknown as PluginHost;

describe('PluginRegistry version compatibility', () => {
  let registry: PluginRegistry;

  beforeEach(() => {
    // Get a fresh registry (clear singleton state)
    registry = PluginRegistry.getInstance();
    registry.clear();
  });

  it('activates plugin with no minHostVersion', async () => {
    const plugin = createMockPlugin('test-1');
    const manifest = createMockManifest('test-1');

    registry.register(plugin, manifest);
    await registry.activate('test-1', mockHost);

    expect(registry.getStatus('test-1')).toBe('active');
    expect(plugin.activate).toHaveBeenCalled();
  });

  it('activates plugin requiring same SDK version', async () => {
    const plugin = createMockPlugin('test-2', '1.0.0');
    const manifest = createMockManifest('test-2', '1.0.0');

    registry.register(plugin, manifest);
    await registry.activate('test-2', mockHost);

    expect(registry.getStatus('test-2')).toBe('active');
  });

  it('activates plugin requiring older SDK version', async () => {
    const plugin = createMockPlugin('test-3', '0.9.0');
    const manifest = createMockManifest('test-3', '0.9.0');

    registry.register(plugin, manifest);
    await registry.activate('test-3', mockHost);

    expect(registry.getStatus('test-3')).toBe('active');
  });

  it('marks plugin as incompatible when requiring newer SDK', async () => {
    const plugin = createMockPlugin('test-4', '2.0.0');
    const manifest = createMockManifest('test-4', '2.0.0');

    registry.register(plugin, manifest);
    await registry.activate('test-4', mockHost);

    expect(registry.getStatus('test-4')).toBe('incompatible');
    expect(plugin.activate).not.toHaveBeenCalled();

    const reg = registry.get('test-4');
    expect(reg?.error).toContain('requires SDK 2.0.0');
  });

  it('uses manifest minHostVersion over plugin property', async () => {
    // Plugin says 0.5.0 but manifest says 2.0.0 — manifest wins
    const plugin = createMockPlugin('test-5', '0.5.0');
    const manifest = createMockManifest('test-5', '2.0.0');

    registry.register(plugin, manifest);
    await registry.activate('test-5', mockHost);

    // Manifest version is checked first, so it should be incompatible
    expect(registry.getStatus('test-5')).toBe('incompatible');
  });

  it('handles minor version compatibility correctly', async () => {
    // SDK is 1.0.0, plugin requires 1.0.1 (patch higher = incompatible)
    const plugin = createMockPlugin('test-6', '1.0.1');
    const manifest = createMockManifest('test-6', '1.0.1');

    registry.register(plugin, manifest);
    await registry.activate('test-6', mockHost);

    expect(registry.getStatus('test-6')).toBe('incompatible');
  });

  it('skips disabled plugins without version check', async () => {
    const plugin = createMockPlugin('test-7', '999.0.0');
    const manifest = createMockManifest('test-7', '999.0.0');

    registry.register(plugin, manifest, { enabled: false });
    await registry.activate('test-7', mockHost);

    expect(registry.getStatus('test-7')).toBe('disabled');
  });
});
