/**
 * Tests for ConnectionManager
 *
 * Tests for connection management including:
 * - Status tracking for bridge, relay, and MCP
 * - Reconnection logic with exponential backoff
 * - Event emission on status changes
 * - Error handling
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

// Mock dependencies before imports
const mockProjectBindingService = {
  on: jest.fn(),
  off: jest.fn(),
  getCurrentProject: jest.fn(),
};

const mockPluginConnector = {
  start: jest.fn(),
  stop: jest.fn(),
  restart: jest.fn(),
  getStatus: jest.fn(),
  on: jest.fn(),
  off: jest.fn(),
};

const mockLogger = {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
};

// Mock fs
jest.mock('../services/analytics', () => new Proxy({}, { get: () => jest.fn() }));

jest.mock('fs', () => ({
  existsSync: jest.fn().mockReturnValue(false),
}));

// Mock path
jest.mock('path', () => ({
  join: jest.fn((...args: string[]) => args.join('/')),
}));

// Mock os
jest.mock('os', () => ({
  homedir: jest.fn().mockReturnValue('/mock/home'),
}));

// Mock services

jest.mock('../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockProjectBindingService,
}));


jest.mock('../plugin-connector', () => ({
  pluginConnector: mockPluginConnector,
}));

jest.mock('../../utils/logger', () => ({
  logger: mockLogger,
}));

jest.mock('../../constants/timing', () => ({
  RETRY_DELAYS: {
    BASE: 1000,
    MULTIPLIER: 2,
  },
}));

// Mock audio-engine-manager
const mockAudioEngineManager = {
  ping: jest.fn<() => Promise<boolean>>().mockResolvedValue(true),
  start: jest.fn<() => Promise<{ status: string; pid: number; port: number }>>().mockResolvedValue({ status: 'running', pid: 12345, port: 9998 }),
  stop: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  getStatus: jest.fn<() => Promise<{ status: string; pid: number; port: number }>>().mockResolvedValue({ status: 'running', pid: 12345, port: 9998 }),
  isRunning: jest.fn<() => boolean>().mockReturnValue(true),
  binaryExists: jest.fn<() => boolean>().mockReturnValue(true),
};

jest.mock('../services/audio-engine-manager', () => ({
  getAudioEngineManager: jest.fn().mockReturnValue(mockAudioEngineManager),
  AudioEngineManager: jest.fn().mockImplementation(() => mockAudioEngineManager),
}));

// Import after mocking
import { ConnectionManager } from '../connection-manager';
import * as fs from 'fs';

describe('ConnectionManager', () => {
  let connectionManager: ConnectionManager;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();

    // Reset mocks to default values

    mockProjectBindingService.getCurrentProject.mockReturnValue(null);

    (mockPluginConnector.start as jest.Mock<() => Promise<void>>).mockResolvedValue(undefined);
    (mockPluginConnector.stop as jest.Mock<() => Promise<void>>).mockResolvedValue(undefined);
    (mockPluginConnector.restart as jest.Mock<() => Promise<void>>).mockResolvedValue(undefined);
    mockPluginConnector.getStatus.mockReturnValue({ running: false, connected: false, plugins: 0, tracks: [] });

    (fs.existsSync as jest.Mock).mockReturnValue(false);

    // Create ConnectionManager instance
    connectionManager = new ConnectionManager();
  });

  afterEach(() => {
    connectionManager.destroy();
    jest.useRealTimers();
  });

  describe('constructor', () => {
    it('should initialize with disconnected status', () => {
      expect(connectionManager['status'].bridge).toBe('disconnected');
    });

    it('S-591C step 3: subscribes to no binding event of the retired store (bound / unbound / synced / out-of-sync)', () => {
      const events = mockProjectBindingService.on.mock.calls.map((c) => c[0]);
      expect(events).toEqual(['structure-violation', 'structure-valid']);
    });
  });

  describe('getStatus', () => {
    it('should return current connection status', async () => {
      const status = await connectionManager.getStatus();

      expect(status).toBeDefined();
      expect(status.bridge).toBe('disconnected');
    });

    it('should include plugin connector status', async () => {
      mockPluginConnector.getStatus.mockReturnValue({
        running: true,
        connected: true,
        plugins: 2,
        tracks: ['track1', 'track2'],
      });

      const status = await connectionManager.getStatus();

      expect(status.pluginConnector).toEqual({
        running: true,
        connected: true,
        plugins: 2,
        tracks: ['track1', 'track2'],
      });
    });
  });

  describe('updateStatus', () => {
    it('should emit status-change when bridge status changes', () => {
      const listener = jest.fn();
      connectionManager.on('status-change', listener);

      connectionManager['updateStatus']('bridge', 'connected');

      expect(listener).toHaveBeenCalledWith(expect.objectContaining({
        bridge: 'connected',
      }));
    });

    it('should clear error when status becomes connected', () => {
      // Set an error first
      connectionManager['status'].lastError = {
        service: 'bridge',
        message: 'Test error',
        timestamp: Date.now(),
      };

      connectionManager['updateStatus']('bridge', 'connected');

      expect(connectionManager['status'].lastError).toBeUndefined();
    });

    it('should not clear error for different service', () => {
      connectionManager['status'].lastError = {
        service: 'plugin-connector',
        message: 'Plugin connector error',
        timestamp: Date.now(),
      };

      connectionManager['updateStatus']('bridge', 'connected');

      expect(connectionManager['status'].lastError).toBeDefined();
      expect(connectionManager['status'].lastError?.service).toBe('plugin-connector');
    });

    it('should not emit if status unchanged', () => {
      connectionManager['status'].bridge = 'disconnected';

      const listener = jest.fn();
      connectionManager.on('status-change', listener);

      connectionManager['updateStatus']('bridge', 'disconnected');

      expect(listener).not.toHaveBeenCalled();
    });

  });

  describe('setError', () => {
    it('should set lastError with correct properties', () => {
      // Add error listener to prevent unhandled error
      connectionManager.on('error', () => {});

      connectionManager['setError']('bridge', 'Test error message');

      expect(connectionManager['status'].lastError).toEqual({
        service: 'bridge',
        message: 'Test error message',
        timestamp: expect.any(Number),
      });
    });

    it('should emit error event', () => {
      const listener = jest.fn();
      connectionManager.on('error', listener);

      connectionManager['setError']('bridge', 'Test error');

      expect(listener).toHaveBeenCalledWith(expect.objectContaining({
        service: 'bridge',
        message: 'Test error',
      }));
    });
  });

  describe('reconnect', () => {
    it('re-checks the engine link for any service (the palette still names mcp)', async () => {
      await connectionManager.reconnect('mcp');
      expect(mockAudioEngineManager.ping).toHaveBeenCalled();
    });
  });

  describe('plugin connector methods', () => {
    it('should start plugin connector', async () => {
      await connectionManager.startPluginConnector();

      expect(mockPluginConnector.start).toHaveBeenCalled();
    });

    it('should stop plugin connector', async () => {
      await connectionManager.stopPluginConnector();

      expect(mockPluginConnector.stop).toHaveBeenCalled();
    });

    it('should restart plugin connector', async () => {
      await connectionManager.restartPluginConnector();

      expect(mockPluginConnector.restart).toHaveBeenCalled();
    });
  });

  describe('syncProject', () => {
    it('should return success for the audio engine', async () => {
      const result = await connectionManager.syncProject();

      expect(result.success).toBe(true);
      expect(result.message).toContain('audio engine');
    });
  });

  describe('destroy', () => {

    it('should have removeAllListeners method called', () => {
      // Create a fresh connection manager for this test to verify destroy behavior
      const testConnectionManager = new ConnectionManager();

      const removeAllListenersSpy = jest.spyOn(testConnectionManager, 'removeAllListeners');

      testConnectionManager.destroy();

      expect(removeAllListenersSpy).toHaveBeenCalled();

      removeAllListenersSpy.mockRestore();
    });
  });

  describe('bridge failure threshold', () => {
    it('should require 2 consecutive failures before disconnecting', () => {
      expect(connectionManager['BRIDGE_FAILURE_THRESHOLD']).toBe(2);
    });

    it('should track consecutive bridge failures', () => {
      expect(connectionManager['consecutiveBridgeFailures']).toBe(0);
    });
  });

});
