/**
 * TrackPoolService Tests
 *
 * Tests for the synth track pool that pre-allocates tracks with Surge XT
 * to eliminate audio pauses during MIDI generation.
 */

import { describe, it, expect, beforeEach, jest, afterEach } from '@jest/globals';
import {
  TrackPoolService,
  isPoolTrack,
  POOL_PREFIX,
  POOL_SCENE_NAME,
  TARGET_POOL_SIZE,
  resetTrackPoolService,
  type TransportChecker,
} from '../track-pool-service';

// Mock getPluginIndexSafe
jest.mock('../../../audio-engine/plugin-utils', () => ({
  getPluginIndexSafe: jest.fn().mockResolvedValue({
    found: true,
    pluginIndex: 0,
  } as never),
}));

/** Create a fresh mock engine */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function createMockEngine(): Record<string, jest.Mock<any>> {
  return {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    createTrack: jest.fn<any>().mockImplementation((name: string) =>
      Promise.resolve({ ok: true, data: `guid-${name}` })
    ),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    deleteTrack: jest.fn<any>().mockResolvedValue({ ok: true }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    loadPlugin: jest.fn<any>().mockResolvedValue({ ok: true, data: 0 }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    setTrackMute: jest.fn<any>().mockResolvedValue({ ok: true }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    setTrackName: jest.fn<any>().mockResolvedValue({ ok: true }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    getTrackInfo: jest.fn<any>().mockResolvedValue({
      ok: true,
      data: { id: 'some-id', name: 'some-name' },
    }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    getOrCreateScene: jest.fn<any>().mockResolvedValue({
      ok: true,
      data: { sceneId: 'pool-scene-id', created: true },
    }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    getTrackList: jest.fn<any>().mockResolvedValue({ ok: true, data: [] }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    setSceneMute: jest.fn<any>().mockResolvedValue({ ok: true }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    deleteScene: jest.fn<any>().mockResolvedValue({ ok: true }),
  };
}

/** Mock transport checker */
function createMockTransport(playing: boolean = false): TransportChecker {
  return {
    getPlayingDeck: jest.fn<() => string | null>().mockReturnValue(playing ? 'loop-a' : null),
  };
}

describe('TrackPoolService', () => {
  let service: TrackPoolService;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let mockEngine: Record<string, jest.Mock<any>>;
  let mockTransport: TransportChecker;

  beforeEach(() => {
    jest.useFakeTimers();
    resetTrackPoolService();
    service = new TrackPoolService();
    mockEngine = createMockEngine();
    mockTransport = createMockTransport(false);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('isPoolTrack', () => {
    it('returns true for pool track names', () => {
      expect(isPoolTrack('__pool_0')).toBe(true);
      expect(isPoolTrack('__pool_42')).toBe(true);
      expect(isPoolTrack(`${POOL_PREFIX}test`)).toBe(true);
    });

    it('returns false for regular track names', () => {
      expect(isPoolTrack('sas-abc123')).toBe(false);
      expect(isPoolTrack('My Track')).toBe(false);
      expect(isPoolTrack('')).toBe(false);
      expect(isPoolTrack('pool_0')).toBe(false);
    });
  });

  describe('initialize', () => {
    it('creates the target number of pool tracks', async () => {
      await service.initialize(mockEngine as any, mockTransport);

      expect(service.getPoolSize()).toBe(TARGET_POOL_SIZE);
      expect(mockEngine.createTrack).toHaveBeenCalledTimes(TARGET_POOL_SIZE);
      expect(mockEngine.loadPlugin).toHaveBeenCalledTimes(TARGET_POOL_SIZE);
      expect(mockEngine.setTrackMute).toHaveBeenCalledTimes(TARGET_POOL_SIZE);
    });

    it('creates __pool scene on initialize and mutes it', async () => {
      await service.initialize(mockEngine as any, mockTransport);

      expect(mockEngine.getOrCreateScene).toHaveBeenCalledWith(POOL_SCENE_NAME);
      expect(mockEngine.setSceneMute).toHaveBeenCalledWith('pool-scene-id', true);
    });

    it('creates tracks with pool prefix names inside __pool scene', async () => {
      await service.initialize(mockEngine as any, mockTransport);

      expect(mockEngine.createTrack).toHaveBeenCalledWith('__pool_0', undefined, 'pool-scene-id');
      expect(mockEngine.createTrack).toHaveBeenCalledWith('__pool_1', undefined, 'pool-scene-id');
      expect(mockEngine.createTrack).toHaveBeenCalledWith('__pool_2', undefined, 'pool-scene-id');
    });

    it('creates pool tracks with poolSceneId and NO allowRoot', async () => {
      await service.initialize(mockEngine as any, mockTransport);

      // Pool tracks use the __pool scene — no allowRoot param
      for (const call of mockEngine.createTrack.mock.calls) {
        expect(call[2]).toBe('pool-scene-id'); // sceneId
        expect(call[3]).toBeUndefined();       // no allowRoot
      }
    });

    it('degrades gracefully when __pool scene creation fails', async () => {
      mockEngine.getOrCreateScene.mockResolvedValue({ ok: false, error: 'engine down' });

      await service.initialize(mockEngine as any, mockTransport);

      // No pool tracks should be created since there's no pool scene
      expect(service.getPoolSize()).toBe(0);
      expect(mockEngine.createTrack).not.toHaveBeenCalled();
    });

    it('loads the built-in synth on each pool track', async () => {
      await service.initialize(mockEngine as any, mockTransport);

      const calls = mockEngine.loadPlugin.mock.calls;
      for (let i = 0; i < TARGET_POOL_SIZE; i++) {
        expect(calls[i][1]).toBe('Simulacrum');
      }
    });

    it('mutes each pool track individually', async () => {
      await service.initialize(mockEngine as any, mockTransport);

      // Each pool track should be individually muted
      for (let i = 0; i < TARGET_POOL_SIZE; i++) {
        expect(mockEngine.setTrackMute).toHaveBeenCalledWith(`guid-__pool_${i}`, true);
      }
    });

    it('degrades gracefully when plugin load fails', async () => {
      mockEngine.loadPlugin
        .mockResolvedValueOnce({ ok: false, error: 'Plugin not found' })
        .mockResolvedValueOnce({ ok: true, data: 0 })
        .mockResolvedValueOnce({ ok: true, data: 0 });

      await service.initialize(mockEngine as any, mockTransport);

      // First track fails, rest succeed → pool size = TARGET_POOL_SIZE - 1
      expect(service.getPoolSize()).toBe(TARGET_POOL_SIZE - 1);
      // Failed track should be cleaned up
      expect(mockEngine.deleteTrack).toHaveBeenCalledWith('guid-__pool_0');
    });

    it('degrades gracefully when track creation fails', async () => {
      mockEngine.createTrack
        .mockResolvedValueOnce({ ok: false, error: 'Track limit reached' })
        .mockResolvedValueOnce({ ok: true, data: 'guid-__pool_1' })
        .mockResolvedValueOnce({ ok: true, data: 'guid-__pool_2' });

      await service.initialize(mockEngine as any, mockTransport);

      // First track fails, rest succeed → pool size = TARGET_POOL_SIZE - 1
      expect(service.getPoolSize()).toBe(TARGET_POOL_SIZE - 1);
    });

    it('handles complete initialization failure gracefully', async () => {
      mockEngine.createTrack.mockResolvedValue({ ok: false, error: 'Engine error' });

      await service.initialize(mockEngine as any, mockTransport);

      expect(service.getPoolSize()).toBe(0);
    });
  });

  describe('reinitialize', () => {
    it('is a no-op before initialize() has provided an engine', async () => {
      await expect(service.reinitialize()).resolves.toBeUndefined();
      expect(mockEngine.getOrCreateScene).not.toHaveBeenCalled();
    });

    it('recovers an empty pool once the engine can load Surge XT', async () => {
      // Boot-time scenario: Surge XT not in the engine's plugin list yet
      mockEngine.loadPlugin.mockResolvedValue({
        ok: false,
        error: 'Failed to load plugin: Surge XT',
      });
      await service.initialize(mockEngine as any, mockTransport);
      expect(service.getPoolSize()).toBe(0);

      // Setup wizard installed Surge XT and the engine rescanned its list
      mockEngine.loadPlugin.mockResolvedValue({ ok: true, data: 0 });
      await service.reinitialize();

      expect(service.getPoolSize()).toBe(TARGET_POOL_SIZE);
    });

    it('drains leftover pool tracks before recreating them', async () => {
      await service.initialize(mockEngine as any, mockTransport);
      expect(service.getPoolSize()).toBe(TARGET_POOL_SIZE);

      // Engine reports the previously created pool tracks
      mockEngine.getTrackList.mockResolvedValue({
        ok: true,
        data: [
          { id: 'guid-__pool_0', name: '__pool_0' },
          { id: 'guid-__pool_1', name: '__pool_1' },
          { id: 'guid-__pool_2', name: '__pool_2' },
        ],
      });

      await service.reinitialize();

      // Old tracks deleted, fresh ones created, pool back at target size
      expect(mockEngine.deleteTrack).toHaveBeenCalledWith('guid-__pool_0');
      expect(mockEngine.deleteTrack).toHaveBeenCalledWith('guid-__pool_1');
      expect(mockEngine.deleteTrack).toHaveBeenCalledWith('guid-__pool_2');
      expect(service.getPoolSize()).toBe(TARGET_POOL_SIZE);
    });
  });

  describe('claimTrack', () => {
    beforeEach(async () => {
      await service.initialize(mockEngine as any, mockTransport);
    });

    it('returns a track and decrements pool size', async () => {
      const track = await service.claimTrack();

      expect(track).not.toBeNull();
      expect(track!.engineTrackId).toBeTruthy();
      expect(typeof track!.pluginIndex).toBe('number');
      expect(service.getPoolSize()).toBe(TARGET_POOL_SIZE - 1);
    });

    it('returns null when pool is empty', async () => {
      for (let i = 0; i < TARGET_POOL_SIZE; i++) {
        await service.claimTrack();
      }
      const track = await service.claimTrack();

      expect(track).toBeNull();
      expect(service.getPoolSize()).toBe(0);
    });

    it('validates track exists in engine before returning', async () => {
      const track = await service.claimTrack();

      expect(track).not.toBeNull();
      // getTrackInfo should have been called to validate
      expect(mockEngine.getTrackInfo).toHaveBeenCalledWith(track!.engineTrackId);
    });

    it('discards stale tracks and returns null if all stale', async () => {
      // Make all getTrackInfo calls return not-ok (stale)
      mockEngine.getTrackInfo.mockResolvedValue({ ok: false, error: 'Not found' });

      const track = await service.claimTrack();

      expect(track).toBeNull();
      expect(service.getPoolSize()).toBe(0);
    });

    it('skips stale tracks and returns valid ones', async () => {
      // Last track popped is stale, second-to-last succeeds
      mockEngine.getTrackInfo
        .mockResolvedValueOnce({ ok: false, error: 'Not found' })
        .mockResolvedValueOnce({ ok: true, data: { id: 'valid' } });

      const track = await service.claimTrack();

      expect(track).not.toBeNull();
      // Pool had TARGET_POOL_SIZE tracks; one stale popped + one valid claimed = 2 consumed
      expect(service.getPoolSize()).toBe(TARGET_POOL_SIZE - 2);
    });

    it('returns null when engine is not initialized', async () => {
      const uninitService = new TrackPoolService();
      const track = await uninitService.claimTrack();

      expect(track).toBeNull();
    });
  });

  describe('drain', () => {
    it('deletes all pool tracks from engine and clears array', async () => {
      await service.initialize(mockEngine as any, mockTransport);
      expect(service.getPoolSize()).toBe(TARGET_POOL_SIZE);

      await service.drain();

      expect(service.getPoolSize()).toBe(0);
      // deleteTrack called for each pool track
      expect(mockEngine.deleteTrack).toHaveBeenCalledTimes(TARGET_POOL_SIZE);
    });

    it('deletes __pool scene and resets poolSceneId and replenishInProgress', async () => {
      await service.initialize(mockEngine as any, mockTransport);

      await service.drain();

      // Pool scene should have been deleted
      expect(mockEngine.deleteScene).toHaveBeenCalledWith('pool-scene-id');

      // Re-initialization should work cleanly after drain
      mockEngine.createTrack.mockClear();
      mockEngine.loadPlugin.mockClear();
      mockEngine.setTrackMute.mockClear();
      mockEngine.getOrCreateScene.mockClear();
      mockEngine.setSceneMute.mockClear();
      mockEngine.deleteScene.mockClear();

      await service.initialize(mockEngine as any, mockTransport);
      expect(service.getPoolSize()).toBe(TARGET_POOL_SIZE);
      expect(mockEngine.getOrCreateScene).toHaveBeenCalledWith(POOL_SCENE_NAME);
    });

    it('handles delete failures gracefully', async () => {
      await service.initialize(mockEngine as any, mockTransport);
      mockEngine.deleteTrack.mockRejectedValue(new Error('Delete failed'));

      await service.drain();

      expect(service.getPoolSize()).toBe(0);
    });

    it('works when pool is already empty', async () => {
      await service.drain();
      expect(service.getPoolSize()).toBe(0);
    });
  });

  describe('clearStalePool', () => {
    it('clears pool entries without deleting engine tracks', async () => {
      await service.initialize(mockEngine as any, mockTransport);
      expect(service.getPoolSize()).toBe(TARGET_POOL_SIZE);

      mockEngine.deleteTrack.mockClear();
      service.clearStalePool();

      expect(service.getPoolSize()).toBe(0);
      // Should NOT call deleteTrack
      expect(mockEngine.deleteTrack).not.toHaveBeenCalled();
    });
  });

  describe('replenishment', () => {
    beforeEach(() => {
      // Use real timers for replenishment tests — fake timers cause
      // issues with async promise resolution inside setTimeout callbacks
      jest.useRealTimers();
    });

    it('schedules replenishment after claiming a track', async () => {
      await service.initialize(mockEngine as any, mockTransport);
      mockEngine.createTrack.mockClear();
      mockEngine.loadPlugin.mockClear();
      mockEngine.setTrackMute.mockClear();

      await service.claimTrack();

      // Wait for replenish delay + processing time
      await new Promise<void>((resolve) => setTimeout(resolve, 4000));

      // Should have created 1 new pool track to replace the claimed one
      expect(mockEngine.createTrack).toHaveBeenCalled();
      // Replenished tracks should use the pool scene, not allowRoot
      for (const call of mockEngine.createTrack.mock.calls) {
        expect(call[2]).toBe('pool-scene-id');
        expect(call[3]).toBeUndefined();
      }
    }, 10000);

    it('skips replenishment when transport is playing', async () => {
      // Initialize with stopped transport so pool fills
      (mockTransport.getPlayingDeck as jest.Mock).mockReturnValue(null);
      await service.initialize(mockEngine as any, mockTransport);
      mockEngine.createTrack.mockClear();

      // Now set transport to playing before claiming
      (mockTransport.getPlayingDeck as jest.Mock).mockReturnValue('loop-a');

      await service.claimTrack();

      // Wait for replenish delay + processing time
      await new Promise<void>((resolve) => setTimeout(resolve, 4000));

      // Should NOT create tracks while playing
      expect(mockEngine.createTrack).not.toHaveBeenCalled();
    }, 10000);

    it('creates tracks when transport is stopped', async () => {
      await service.initialize(mockEngine as any, mockTransport);
      mockEngine.createTrack.mockClear();
      mockEngine.loadPlugin.mockClear();

      // Claim all tracks
      for (let i = 0; i < TARGET_POOL_SIZE; i++) {
        await service.claimTrack();
      }
      expect(service.getPoolSize()).toBe(0);

      // Transport is stopped
      (mockTransport.getPlayingDeck as jest.Mock).mockReturnValue(null);

      // Wait for replenish delay + processing time
      await new Promise<void>((resolve) => setTimeout(resolve, 4000));

      // Should attempt to create replacement tracks
      expect(mockEngine.createTrack).toHaveBeenCalled();
    }, 10000);
  });

  describe('getPoolSize', () => {
    it('returns 0 before initialization', () => {
      expect(service.getPoolSize()).toBe(0);
    });

    it('returns correct count after initialization', async () => {
      await service.initialize(mockEngine as any, mockTransport);
      expect(service.getPoolSize()).toBe(TARGET_POOL_SIZE);
    });

    it('decrements after claim', async () => {
      await service.initialize(mockEngine as any, mockTransport);
      await service.claimTrack();
      expect(service.getPoolSize()).toBe(TARGET_POOL_SIZE - 1);
    });
  });
});
