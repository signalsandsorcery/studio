/**
 * Tests for PluginHostImpl scoped data methods
 *
 * Verifies:
 * - getSceneData / setSceneData work through to plugin_data table
 * - getProjectData / setProjectData work correctly
 * - Scene change listeners fire when scene changes
 * - _setProjectId initializes the data service
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

// Import better-sqlite3 BEFORE any jest.mock calls so the native module loads
// before fs gets mocked
import Database from 'better-sqlite3';

let testDb: Database.Database;

// Mock getSharedEngine
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve({})),
  onSharedEngineEvent: jest.fn().mockReturnValue(() => {}),
}));

// Mock fs — use requireActual inside factory to preserve native module loading
jest.mock('fs', () => {
  const actual = jest.requireActual<typeof import('fs')>('fs');
  return {
    ...actual,
    existsSync: jest.fn().mockReturnValue(true),
    mkdirSync: jest.fn(),
  };
});

// Mock the LLM service
jest.mock('../llm-service', () => ({
  LLMService: {
    getInstance: jest.fn().mockReturnValue({
      isAvailable: jest.fn().mockReturnValue(false),
    }),
  },
}));

// Mock MidiProcessor
jest.mock('../../../services/midi/post-processing/midi-processor', () => ({
  MidiProcessor: {
    processClipSpec: jest.fn(),
    clampToRegister: jest.fn(),
  },
}));

// Mock paths
jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: jest.fn().mockReturnValue('/tmp/test-data'),
}));

// Mock toast-helper
jest.mock('../../toast-helper', () => ({
  showToast: jest.fn(),
}));

// Mock plugin-preset-service
jest.mock('../plugin-preset-service', () => ({
  PluginPresetService: jest.fn().mockImplementation(() => ({
    getPresets: jest.fn().mockReturnValue([]),
    save: jest.fn(),
    delete: jest.fn(),
    getCategories: jest.fn().mockReturnValue([]),
  })),
}));

// Mock metrics-logger
jest.mock('../metrics-logger', () => ({
  logMetricsEvent: jest.fn(),
}));

import { PluginHostImpl } from '../plugin-host-impl';
import { PluginError } from '../../../shared/types/plugin-sdk.types';
import { createTestDatabase } from '../../../test/helpers/create-test-database';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

describe('PluginHostImpl scoped data', () => {
  const pluginId = '@signalsandsorcery/test-plugin';
  const projectId = 'proj-123';

  beforeEach(async () => {
    testDb = await createTestDatabase();
  });

  afterEach(() => {
    testDb.close();
  });

  it('throws when no project is bound', async () => {
    const host = new PluginHostImpl(pluginId);

    await expect(host.getProjectData('key')).rejects.toThrow(PluginError);
    await expect(host.setProjectData('key', 'val')).rejects.toThrow(PluginError);
    await expect(host.getSceneData('scene-1', 'key')).rejects.toThrow(PluginError);
  });

  it('works after project is bound via constructor', async () => {
    const host = new PluginHostImpl(pluginId, { projectId });

    await host.setProjectData('myKey', 42);
    const result = await host.getProjectData<number>('myKey');
    expect(result).toBe(42);
  });

  it('works after project is bound via _setProjectId', async () => {
    const host = new PluginHostImpl(pluginId);
    host._setProjectId(projectId);

    await host.setProjectData('hello', 'world');
    const result = await host.getProjectData<string>('hello');
    expect(result).toBe('world');
  });

  it('scene data is persisted per scene', async () => {
    const host = new PluginHostImpl(pluginId, { projectId });

    await host.setSceneData('scene-A', 'pattern', [1, 2, 3]);
    await host.setSceneData('scene-B', 'pattern', [4, 5, 6]);

    const dataA = await host.getSceneData<number[]>('scene-A', 'pattern');
    const dataB = await host.getSceneData<number[]>('scene-B', 'pattern');

    expect(dataA).toEqual([1, 2, 3]);
    expect(dataB).toEqual([4, 5, 6]);
  });

  it('getAllSceneData returns all keys for a scene', async () => {
    const host = new PluginHostImpl(pluginId, { projectId });

    await host.setSceneData('scene-X', 'a', 'alpha');
    await host.setSceneData('scene-X', 'b', 'beta');

    const all = await host.getAllSceneData('scene-X');
    expect(all).toEqual({ a: 'alpha', b: 'beta' });
  });

  it('deleteSceneData removes a key', async () => {
    const host = new PluginHostImpl(pluginId, { projectId });

    await host.setSceneData('scene-Y', 'temp', 'value');
    await host.deleteSceneData('scene-Y', 'temp');

    const result = await host.getSceneData('scene-Y', 'temp');
    expect(result).toBeNull();
  });

  it('_setProjectId switches data service to new project', async () => {
    const host = new PluginHostImpl(pluginId, { projectId: 'proj-A' });
    await host.setProjectData('key', 'proj-A-data');

    // Switch to different project
    host._setProjectId('proj-B');
    await host.setProjectData('key', 'proj-B-data');

    // Data should be for proj-B now
    const result = await host.getProjectData<string>('key');
    expect(result).toBe('proj-B-data');

    // Switch back - proj-A data should still be there
    host._setProjectId('proj-A');
    const resultA = await host.getProjectData<string>('key');
    expect(resultA).toBe('proj-A-data');
  });
});

describe('PluginHostImpl scene change listeners', () => {
  it('fires scene change listeners when scene changes', () => {
    const host = new PluginHostImpl('@signalsandsorcery/test');
    const listener = jest.fn();

    host.onSceneChange(listener);
    host._setActiveSceneId('scene-1');

    expect(listener).toHaveBeenCalledWith('scene-1');
  });

  it('does not fire when scene is set to same value', () => {
    const host = new PluginHostImpl('@signalsandsorcery/test');
    const listener = jest.fn();

    host._setActiveSceneId('scene-1');
    host.onSceneChange(listener);
    host._setActiveSceneId('scene-1'); // Same value

    expect(listener).not.toHaveBeenCalled();
  });

  it('unsubscribe stops listener from firing', () => {
    const host = new PluginHostImpl('@signalsandsorcery/test');
    const listener = jest.fn();

    const unsub = host.onSceneChange(listener);
    unsub();
    host._setActiveSceneId('scene-2');

    expect(listener).not.toHaveBeenCalled();
  });

  it('_cleanup preserves scene change listeners (IPC-bridge listeners survive project switch)', () => {
    const host = new PluginHostImpl('@signalsandsorcery/test');
    const listener = jest.fn();

    host.onSceneChange(listener);
    host._cleanup();
    host._setActiveSceneId('scene-3');

    // IPC-bridge listeners are NOT cleared by _cleanup — they survive project switches
    expect(listener).toHaveBeenCalledWith('scene-3');
  });
});
