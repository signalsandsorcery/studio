/**
 * Performance Queue Service Unit Tests
 *
 * Tests the PerformanceQueueService which manages the queue for
 * the performance deck (loop-b) with render-aware transitions.
 */

import { jest } from '@jest/globals';
import type { TransitionEvent } from '../../../audio-engine/engine-client';

// Mock the EngineClient
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(),
}));


import {
  PerformanceQueueService,
  getPerformanceQueueService,
  resetPerformanceQueueService,
} from '../performance-queue-service';
import { getSharedEngine } from '../../../audio-engine/engine-client';

describe('PerformanceQueueService', () => {
  let service: PerformanceQueueService;
  let mockEngine: {
    performanceDeckQueueLoop: jest.MockedFunction<(filePath: string, bpm: number, barCount: number, sceneId?: string) => Promise<{ ok: boolean; error?: string; data?: { success: boolean; filePath: string; bpm: number; barCount: number; sceneId: string } }>>;
    performanceDeckClearQueue: jest.MockedFunction<() => Promise<{ ok: boolean; error?: string; data?: { success: boolean; clearedSceneId: string } }>>;
    performanceDeckCheckTransitionEvent: jest.MockedFunction<() => Promise<{ ok: boolean; error?: string; data?: TransitionEvent }>>;
    performanceDeckGetCurrentSceneId: jest.MockedFunction<() => Promise<{ ok: boolean; error?: string; data?: { success: boolean; sceneId: string | null } }>>;
    performanceDeckGetQueuedLoopInfo: jest.MockedFunction<() => Promise<{ ok: boolean; error?: string; data?: { hasQueuedLoop: boolean; sceneId?: string; filePath?: string; bpm?: number; barCount?: number } }>>;
  };

  beforeEach(() => {
    // Reset singleton
    resetPerformanceQueueService();

    // Create mock engine
    mockEngine = {
      performanceDeckQueueLoop: jest.fn<(filePath: string, bpm: number, barCount: number, sceneId?: string) => Promise<{ ok: boolean; error?: string; data?: { success: boolean; filePath: string; bpm: number; barCount: number; sceneId: string } }>>().mockResolvedValue({
        ok: true,
        data: { success: true, filePath: '/test/path.wav', bpm: 120, barCount: 4, sceneId: 'test-id' },
      }),
      performanceDeckClearQueue: jest.fn<() => Promise<{ ok: boolean; error?: string; data?: { success: boolean; clearedSceneId: string } }>>().mockResolvedValue({
        ok: true,
        data: { success: true, clearedSceneId: '' },
      }),
      performanceDeckCheckTransitionEvent: jest.fn<() => Promise<{ ok: boolean; error?: string; data?: TransitionEvent }>>().mockResolvedValue({
        ok: true,
        data: { occurred: false, previousSceneId: '', newSceneId: '', loopCount: 0 },
      }),
      performanceDeckGetCurrentSceneId: jest.fn<() => Promise<{ ok: boolean; error?: string; data?: { success: boolean; sceneId: string | null } }>>().mockResolvedValue({
        ok: true,
        data: { success: true, sceneId: null },
      }),
      performanceDeckGetQueuedLoopInfo: jest.fn<() => Promise<{ ok: boolean; error?: string; data?: { hasQueuedLoop: boolean; sceneId?: string; filePath?: string; bpm?: number; barCount?: number } }>>().mockResolvedValue({
        ok: true,
        data: { hasQueuedLoop: false },
      }),
    };

    (getSharedEngine as jest.MockedFunction<typeof getSharedEngine>).mockResolvedValue(
      mockEngine as unknown as Awaited<ReturnType<typeof getSharedEngine>>
    );

    // Create service instance
    service = new PerformanceQueueService();
  });

  afterEach(() => {
    service.stopPolling();
    resetPerformanceQueueService();
    jest.clearAllMocks();
  });

  describe('getState', () => {
    it('should return initial state', () => {
      const state = service.getState();

      expect(state.currentlyPlaying).toBeNull();
      expect(state.queuedItem).toBeNull();
      expect(state.isPolling).toBe(false);
      expect(state.lastTransitionTime).toBeNull();
      expect(state.lastTransitionEvent).toBeNull();
    });
  });

  describe('clearQueue', () => {
    it('should clear queue and update state', async () => {
      // First queue something (core Deck B's path: an already-rendered file)
      await service.queueFile('scene-123', 'scene', '/test/path.wav', 120, 4);

      // Then clear
      await service.clearQueue();

      const state = service.getState();
      expect(state.queuedItem).toBeNull();
      expect(mockEngine.performanceDeckClearQueue).toHaveBeenCalled();
    });
  });

  describe('listeners', () => {
    it('should notify listeners on state change', async () => {
      const listener = jest.fn();
      service.addListener(listener);

      await service.queueFile('scene-123', 'scene', '/test/path.wav', 120, 4);

      expect(listener).toHaveBeenCalled();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const calledState = listener.mock.calls[0][0] as any;
      expect(calledState.queuedItem?.id).toBe('scene-123');
    });

    it('should remove listener when unsubscribe is called', async () => {
      const listener = jest.fn();
      const unsubscribe = service.addListener(listener);

      unsubscribe();

      await service.queueFile('scene-123', 'scene', '/test/path.wav', 120, 4);

      // Listener should not be called after unsubscribe
      expect(listener).not.toHaveBeenCalled();
    });
  });

  describe('polling', () => {
    it('should start polling and update state', () => {
      service.startPolling();

      const state = service.getState();
      expect(state.isPolling).toBe(true);
    });

    it('should stop polling and update state', () => {
      service.startPolling();
      service.stopPolling();

      const state = service.getState();
      expect(state.isPolling).toBe(false);
    });

    it('should not start polling twice', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const consoleLog = jest.spyOn(console, 'log').mockImplementation((() => {}) as any);

      service.startPolling();
      service.startPolling();

      expect(consoleLog).toHaveBeenCalledWith(
        expect.stringContaining('Already polling')
      );

      consoleLog.mockRestore();
    });
  });

  describe('singleton', () => {
    it('should return same instance from getPerformanceQueueService', () => {
      const instance1 = getPerformanceQueueService();
      const instance2 = getPerformanceQueueService();

      expect(instance1).toBe(instance2);
    });

    it('should create new instance after reset', () => {
      const instance1 = getPerformanceQueueService();
      resetPerformanceQueueService();
      const instance2 = getPerformanceQueueService();

      expect(instance1).not.toBe(instance2);
    });
  });

  describe('Polling interval guard', () => {
    it('POLL_INTERVAL_MS should be >= 100ms to prevent excessive RPC load', () => {
      // The polling interval must not regress below 100ms.
      // At 50ms (20 RPC calls/sec), the engine is hammered with unnecessary requests
      // since transitions occur at bar boundaries (typically every 2+ seconds).
      const service = new PerformanceQueueService();
      // Access the private field via bracket notation for testing
      const interval = (service as unknown as { POLL_INTERVAL_MS: number }).POLL_INTERVAL_MS;
      expect(interval).toBeGreaterThanOrEqual(200);
    });
  });
});
