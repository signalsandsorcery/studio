/**
 * Tests for gateway:get-usage IPC handler
 *
 * Verifies that the nested gateway response { tokens: {...}, audio: {...} }
 * is flattened to the flat TokenUsageInfo shape expected by the renderer.
 */

import { jest, describe, it, expect, beforeEach } from '@jest/globals';

// ---- Mock state ----

const ipcHandlers: Map<string, (...args: unknown[]) => Promise<unknown>> = new Map();
const mockGetUserUsage = jest.fn<() => Promise<unknown>>();

const mockConnectionManager = {
  getStatus: jest.fn(),
  on: jest.fn(),
};

// ---- Jest mocks ----

jest.mock('../services/analytics', () => new Proxy({}, { get: () => jest.fn() }));

jest.mock('electron', () => ({
  ipcMain: {
    handle: jest.fn((channel: string, handler: (...args: unknown[]) => Promise<unknown>) => {
      ipcHandlers.set(channel, handler);
    }),
    removeHandler: jest.fn(),
  },
  BrowserWindow: jest.fn(),
  shell: { openExternal: jest.fn() },
  dialog: { showOpenDialog: jest.fn(), showSaveDialog: jest.fn() },
  app: { getPath: jest.fn(() => '/tmp'), getVersion: jest.fn(() => '1.0.0') },
}));

jest.mock('../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => Promise.resolve({})),
  onSharedEngineEvent: jest.fn(),
  EngineClient: jest.fn(),
}));

jest.mock('../services/playback-rule-engine', () => ({
  getPlaybackRuleEngine: jest.fn(() => ({
    prepareForPlayback: jest.fn(),
    getPlayingDeck: jest.fn(() => null),
    setPlaybackMode: jest.fn(),
    setOnPlaybackStalled: jest.fn(),
    isDeckCurrentlyPlaying: jest.fn(() => false),
    syncPlayingState: jest.fn(),
  })),
}));

jest.mock('../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: jest.fn(),
    isHealthy: jest.fn(() => true),
  },
}));

jest.mock('../../shared/paths', () => ({
  getConsistentUserDataPath: jest.fn(() => '/tmp/test-user-data'),
}));

jest.mock('../index', () => ({
  store: {
    get: jest.fn(),
    set: jest.fn(),
  },
}));
// The settings store moved to config-store (lazy init, D-660 WIP 9015d221); modules import it from there now.
jest.mock('../config-store', () => jest.requireMock('../index'));


jest.mock('../connection-manager', () => ({
  ConnectionManager: jest.fn().mockImplementation(() => mockConnectionManager),
}));

jest.mock('../services/gateway-client', () => ({
  getUserUsage: (...args: unknown[]) => mockGetUserUsage(...(args as [])),
  getGatewayUser: jest.fn(),
  gatewayChat: jest.fn(),
}));

jest.mock('../services/track-pool-service', () => ({
  getTrackPoolService: jest.fn(() => ({ claimTrack: jest.fn() })),
}));

jest.mock('../../music-engine/services/engine-preset-service', () => ({
  EnginePresetService: jest.fn().mockImplementation(() => ({
    getRandomPreset: jest.fn(),
  })),
}));

jest.mock('../../audio-engine/plugin-utils', () => ({
  getPluginIndexSafe: jest.fn(),
}));

jest.mock('../../music-engine/services/note-range-analyzer', () => ({
  buildPresetCategory: jest.fn(),
}));

// ---- Tests ----

describe('gateway:get-usage IPC handler', () => {
  let usageHandler: (...args: unknown[]) => Promise<{ success: boolean; data?: unknown; error?: string }>;

  beforeEach(async () => {
    jest.clearAllMocks();
    ipcHandlers.clear();

    const { setupIPC } = await import('../ipc');
    setupIPC(
      null as unknown as import('electron').BrowserWindow,
      mockConnectionManager as unknown as import('../connection-manager').ConnectionManager,
    );

    const handler = ipcHandlers.get('gateway:get-usage');
    expect(handler).toBeDefined();
    usageHandler = handler as typeof usageHandler;
  });

  it('should flatten nested gateway tokens response into flat TokenUsageInfo shape', async () => {
    // Gateway returns nested shape: { tier, tier_display_name, tokens: {...}, audio: {...} }
    mockGetUserUsage.mockResolvedValue({
      tier: 'free',
      tier_display_name: 'Free',
      tokens: {
        daily_used: 12345,
        daily_limit: 100000,
        daily_remaining: 87655,
        monthly_used: 234567,
        monthly_limit: 3000000,
        monthly_remaining: 2765433,
        daily_requests: 10,
        monthly_requests: 42
      },
      audio: {
        daily_used: 5,
        daily_limit: 50,
        daily_remaining: 45,
        monthly_used: 20,
        monthly_limit: 500,
        monthly_remaining: 480
      }
    });

    const result = await usageHandler();

    expect(result.success).toBe(true);
    // Verify the data is flat — matches TokenUsageInfo
    expect(result.data).toEqual({
      tier: 'free',
      tier_display_name: 'Free',
      daily_used: 12345,
      daily_limit: 100000,
      daily_remaining: 87655,
      monthly_used: 234567,
      monthly_limit: 3000000,
      monthly_remaining: 2765433,
      daily_requests: 10,
      monthly_requests: 42
    });
  });

  it('should not include audio fields in the flattened response', async () => {
    mockGetUserUsage.mockResolvedValue({
      tier: 'paid',
      tier_display_name: 'Paid',
      tokens: {
        daily_used: 100,
        daily_limit: 150000,
        daily_remaining: 149900,
        monthly_used: 1000,
        monthly_limit: 4500000,
        monthly_remaining: 4499000,
        daily_requests: 5,
        monthly_requests: 30
      },
      audio: {
        daily_used: 999,
        daily_limit: 50,
        daily_remaining: 0,
        monthly_used: 9999,
        monthly_limit: 500,
        monthly_remaining: 0
      }
    });

    const result = await usageHandler();

    expect(result.success).toBe(true);
    const data = result.data as Record<string, unknown>;
    // Token values from tokens object, NOT audio
    expect(data.daily_used).toBe(100);
    expect(data.monthly_used).toBe(1000);
  });

  it('should return error on failure', async () => {
    mockGetUserUsage.mockRejectedValue(new Error('Network timeout'));

    const result = await usageHandler();

    expect(result.success).toBe(false);
    expect(result.error).toBe('Network timeout');
  });

  it('should handle non-Error thrown values', async () => {
    mockGetUserUsage.mockRejectedValue('string error');

    const result = await usageHandler();

    expect(result.success).toBe(false);
    expect(result.error).toBe('string error');
  });
});
