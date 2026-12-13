/**
 * Tests for track ID mapping functions in ipc.ts
 *
 * Verifies that registerTrackIdMappingIfNeeded correctly updates stale mappings
 * so that engine state change events are translated to the current DB UUID,
 * preventing the bug where solo/mute UI controls appear unresponsive after
 * project re-bind (e.g. era_6 tracks sas-1070/sas-1076).
 */

import { jest, describe, it, expect, beforeEach } from '@jest/globals';

// Mock electron (required because ipc.ts imports from electron)
jest.mock('electron', () => ({
  ipcMain: {
    handle: jest.fn(),
    removeHandler: jest.fn(),
  },
  BrowserWindow: {
    getAllWindows: jest.fn(() => []),
  },
  shell: {
    openExternal: jest.fn(),
    openPath: jest.fn(),
  },
  dialog: {
    showOpenDialog: jest.fn(),
    showSaveDialog: jest.fn(),
  },
  app: {
    getPath: jest.fn(() => '/mock/app/path'),
    getName: jest.fn(() => 'signals-and-sorcery'),
    getVersion: jest.fn(() => '1.0.0'),
  },
}));

// Mock the store from main/index
jest.mock('../index', () => ({
  store: {
    get: jest.fn(),
    set: jest.fn(),
  },
}));

// Mock analytics
jest.mock('../services/analytics', () => new Proxy({}, { get: () => jest.fn() }));

// Mock audio engine
jest.mock('../../audio-engine/engine-client', () => ({
  EngineClient: jest.fn(),
  getSharedEngine: jest.fn(),
  onSharedEngineEvent: jest.fn(),
}));

// Mock MCP manager

// Mock connection manager
jest.mock('../connection-manager', () => ({
  ConnectionManager: jest.fn(),
}));

// Mock project binding service
jest.mock('../../music-engine/services/project-binding-service', () => ({}));

// Mock engine ID migration service
jest.mock('../services/engine-id-migration-service', () => ({
  getEngineItemId: jest.fn(),
  updateSceneEngineItemId: jest.fn(),
}));

// Mock plugin utils
jest.mock('../../audio-engine/plugin-utils', () => ({
  getPluginIndexSafe: jest.fn(),
}));

// Mock crash logger
jest.mock('../crash-logger', () => ({
  appendCrashLog: jest.fn(),
}));

// Mock engine health monitor
jest.mock('../services/engine-health-monitor', () => ({
  EngineHealthMonitor: {
    getInstance: jest.fn(() => ({
      recordEngineCall: jest.fn(),
    })),
  },
}));

// Mock engine state manager
jest.mock('../services/engine-state-manager', () => ({
  EngineStateManager: {
    getInstance: jest.fn(() => ({
      handleTrackStateChanged: jest.fn(),
    })),
  },
}));

// Mock audio engine manager
jest.mock('../services/audio-engine-manager', () => ({
  AudioEngineManager: {
    getInstance: jest.fn(() => ({})),
  },
}));

// Mock playback rule engine
jest.mock('../services/playback-rule-engine', () => ({
  PlaybackRuleEngine: {
    getInstance: jest.fn(() => ({})),
  },
}));

// Mock metrics logger
jest.mock('../services/metrics-logger', () => ({
  MetricsLogger: {
    getInstance: jest.fn(() => ({
      log: jest.fn(),
    })),
  },
}));

import {
  registerTrackIdMapping,
  registerTrackIdMappingIfNeeded,
  registerSampleTrackIdMapping,
  getDbUuidForEngineTrackId,
  hasTrackIdMapping,
  clearAllTrackIdMappings,
} from '../ipc';

describe('Track ID Mapping - Stale UUID Fix', () => {
  beforeEach(() => {
    clearAllTrackIdMappings();
  });

  it('creates a new mapping when none exists', () => {
    registerTrackIdMappingIfNeeded('1039', 'uuid-aaa');
    expect(getDbUuidForEngineTrackId('1039')).toBe('uuid-aaa');
  });

  it('updates mapping when a different UUID is provided (stale mapping fix)', () => {
    // Simulate initial sync registering a stale UUID
    registerTrackIdMapping('1039', 'stale-uuid-3d98f859');

    // Simulate re-bind creating a new DB record with a fresh UUID
    registerTrackIdMappingIfNeeded('1039', 'fresh-uuid-65c8fb96');

    // The mapping must now point to the fresh UUID
    expect(getDbUuidForEngineTrackId('1039')).toBe('fresh-uuid-65c8fb96');
  });

  it('is a no-op when the same UUID is provided', () => {
    registerTrackIdMappingIfNeeded('1039', 'uuid-same');
    registerTrackIdMappingIfNeeded('1039', 'uuid-same');
    expect(getDbUuidForEngineTrackId('1039')).toBe('uuid-same');
  });

  it('returns the updated UUID after a stale mapping update', () => {
    // This simulates the exact bug scenario:
    // 1. First sync registers engine 1039 → stale UUID
    registerTrackIdMapping('1039', 'stale-uuid');
    expect(getDbUuidForEngineTrackId('1039')).toBe('stale-uuid');

    // 2. UI control triggers registerTrackIdMappingIfNeeded with fresh UUID
    registerTrackIdMappingIfNeeded('1039', 'fresh-uuid');

    // 3. Engine sends trackStateChanged with engineTrackId 1039
    //    getDbUuidForEngineTrackId must return the fresh UUID
    expect(getDbUuidForEngineTrackId('1039')).toBe('fresh-uuid');
  });

  it('sample track mappings are unaffected by synth mapping updates', () => {
    // Register a sample track mapping
    registerSampleTrackIdMapping('2000', 'sample-uuid-original');

    // Register and update a synth mapping for a different engine ID
    registerTrackIdMappingIfNeeded('1039', 'synth-uuid-v1');
    registerTrackIdMappingIfNeeded('1039', 'synth-uuid-v2');

    // Sample mapping must be untouched
    expect(getDbUuidForEngineTrackId('2000')).toBe('sample-uuid-original');
    // Synth mapping must be updated
    expect(getDbUuidForEngineTrackId('1039')).toBe('synth-uuid-v2');
  });

  it('hasTrackIdMapping returns true after registerTrackIdMappingIfNeeded', () => {
    expect(hasTrackIdMapping('1039')).toBe(false);
    registerTrackIdMappingIfNeeded('1039', 'uuid-aaa');
    expect(hasTrackIdMapping('1039')).toBe(true);
  });

  it('handles the full era_6 scenario: tracks sas-1070/sas-1076 respond after re-bind', () => {
    // Simulate initial project load registering stale UUIDs
    registerTrackIdMapping('1039', 'stale-uuid-1070');
    registerTrackIdMapping('1044', 'stale-uuid-1076');

    // Verify stale mappings are in place
    expect(getDbUuidForEngineTrackId('1039')).toBe('stale-uuid-1070');
    expect(getDbUuidForEngineTrackId('1044')).toBe('stale-uuid-1076');

    // Simulate scene re-bind creating new DB records with fresh UUIDs
    const freshUuid1070 = '65c8fb96-new-uuid-1070';
    const freshUuid1076 = '78a2bc01-new-uuid-1076';

    // UI control calls trigger registerTrackIdMappingIfNeeded with fresh UUIDs
    registerTrackIdMappingIfNeeded('1039', freshUuid1070);
    registerTrackIdMappingIfNeeded('1044', freshUuid1076);

    // Engine sends trackStateChanged events — translations must use fresh UUIDs
    // (This is the critical assertion: the UI watches these UUIDs)
    expect(getDbUuidForEngineTrackId('1039')).toBe(freshUuid1070);
    expect(getDbUuidForEngineTrackId('1044')).toBe(freshUuid1076);
  });
});
