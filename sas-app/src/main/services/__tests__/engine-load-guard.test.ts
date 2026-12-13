/**
 * EngineLoadGuard Tests
 *
 * Tests resource-aware scheduling logic for heavy engine operations.
 * Validates checkEngineReadyForLoad(), waitForEngineReady(), and
 * getAdaptiveConcurrencyLimit() against cached health metrics.
 */

import { describe, it, expect, beforeEach, jest, afterEach } from '@jest/globals';
import type { EngineHealthSnapshot, StressLevel } from '../engine-health-monitor';
import type { EnginePerformanceMetrics } from '../../../audio-engine/engine-client';

// ============================================
// Mock health monitor
// ============================================

let mockSnapshot: EngineHealthSnapshot = {
  metrics: null,
  stressLevel: 'low',
  xrunRate: 0,
  cpuTrend: 'stable',
  timestamp: Date.now(),
};

let mockStressLevel: StressLevel = 'low';

const mockHealthMonitor = {
  getSnapshot: jest.fn((): EngineHealthSnapshot => mockSnapshot),
  getStressLevel: jest.fn((): StressLevel => mockStressLevel),
};

jest.mock('../engine-health-monitor', () => ({
  getEngineHealthMonitor: jest.fn(() => mockHealthMonitor),
}));

import {
  checkEngineReadyForLoad,
  waitForEngineReady,
  getAdaptiveConcurrencyLimit,
  checkPlaybackReady,
  waitForPlaybackReady,
} from '../engine-load-guard';
import type { LoadGuardResult, PlaybackReadinessResult } from '../engine-load-guard';

// ============================================
// Helpers
// ============================================

function makeMetrics(overrides: Partial<EnginePerformanceMetrics> = {}): EnginePerformanceMetrics {
  return {
    audioCpuPercent: 30,
    xrunCount: 0,
    xrunsSinceLastQuery: 0,
    bufferSizeSamples: 512,
    sampleRate: 44100,
    activeOutputChannels: 4,
    trackCount: 8,
    sceneCount: 2,
    commandQueueUtilization: 0.1,
    decksPlaying: 1,
    uptimeSeconds: 120,
    ...overrides,
  };
}

function setSnapshot(metrics: EnginePerformanceMetrics | null, stressLevel: StressLevel = 'low'): void {
  mockSnapshot = {
    metrics,
    stressLevel,
    xrunRate: 0,
    cpuTrend: 'stable',
    timestamp: Date.now(),
  };
  mockStressLevel = stressLevel;
}

// ============================================
// Tests
// ============================================

describe('engine-load-guard', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    setSnapshot(null);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  // ------------------------------------------
  // checkEngineReadyForLoad
  // ------------------------------------------

  describe('checkEngineReadyForLoad', () => {
    it('should return allowed=true, recommendation=proceed when no metrics available', () => {
      setSnapshot(null);

      const result: LoadGuardResult = checkEngineReadyForLoad();

      expect(result.allowed).toBe(true);
      expect(result.recommendation).toBe('proceed');
    });

    it('should return allowed=true, recommendation=proceed when CPU is low (<80%)', () => {
      setSnapshot(makeMetrics({ audioCpuPercent: 50 }));

      const result: LoadGuardResult = checkEngineReadyForLoad();

      expect(result.allowed).toBe(true);
      expect(result.recommendation).toBe('proceed');
    });

    it('should return allowed=false, recommendation=wait, waitMs=2000 when CPU is 80-90%', () => {
      setSnapshot(makeMetrics({ audioCpuPercent: 85 }));

      const result: LoadGuardResult = checkEngineReadyForLoad();

      expect(result.allowed).toBe(false);
      expect(result.recommendation).toBe('wait');
      expect(result.waitMs).toBe(2000);
      expect(result.reason).toContain('CPU');
      expect(result.reason).toContain('85.0%');
    });

    it('should return allowed=false, recommendation=defer when CPU >90%', () => {
      setSnapshot(makeMetrics({ audioCpuPercent: 95 }));

      const result: LoadGuardResult = checkEngineReadyForLoad();

      expect(result.allowed).toBe(false);
      expect(result.recommendation).toBe('defer');
      expect(result.reason).toContain('CPU');
      expect(result.reason).toContain('95.0%');
    });

    it('should return allowed=false, recommendation=wait, waitMs=2000 when recent xruns detected', () => {
      setSnapshot(makeMetrics({ audioCpuPercent: 50, xrunsSinceLastQuery: 3 }));

      const result: LoadGuardResult = checkEngineReadyForLoad();

      expect(result.allowed).toBe(false);
      expect(result.recommendation).toBe('wait');
      expect(result.waitMs).toBe(2000);
      expect(result.reason).toContain('xruns');
    });

    it('should return allowed=false, recommendation=wait, waitMs=2000 when queue utilization >50%', () => {
      setSnapshot(makeMetrics({ audioCpuPercent: 50, commandQueueUtilization: 0.75 }));

      const result: LoadGuardResult = checkEngineReadyForLoad();

      expect(result.allowed).toBe(false);
      expect(result.recommendation).toBe('wait');
      expect(result.waitMs).toBe(2000);
      expect(result.reason).toContain('queue');
    });

    it('should return defer when both CPU >90% and xruns are present (highest severity wins)', () => {
      // CPU > 90% is checked first and returns 'defer', which is higher severity than 'wait'
      setSnapshot(makeMetrics({ audioCpuPercent: 95, xrunsSinceLastQuery: 5 }));

      const result: LoadGuardResult = checkEngineReadyForLoad();

      expect(result.allowed).toBe(false);
      expect(result.recommendation).toBe('defer');
      expect(result.reason).toContain('CPU');
    });

    it('should return wait (xruns) when CPU is 70% but xruns are present', () => {
      // CPU < 80% so CPU check passes, but xruns are detected
      setSnapshot(makeMetrics({ audioCpuPercent: 70, xrunsSinceLastQuery: 2 }));

      const result: LoadGuardResult = checkEngineReadyForLoad();

      expect(result.allowed).toBe(false);
      expect(result.recommendation).toBe('wait');
      expect(result.reason).toContain('xruns');
    });

    it('should return proceed when CPU is exactly at 80% (threshold is >80)', () => {
      setSnapshot(makeMetrics({ audioCpuPercent: 80 }));

      const result: LoadGuardResult = checkEngineReadyForLoad();

      expect(result.allowed).toBe(true);
      expect(result.recommendation).toBe('proceed');
    });

    it('should return wait when CPU is 81%', () => {
      setSnapshot(makeMetrics({ audioCpuPercent: 81 }));

      const result: LoadGuardResult = checkEngineReadyForLoad();

      expect(result.allowed).toBe(false);
      expect(result.recommendation).toBe('wait');
    });

    it('should return wait (not defer) when CPU is exactly 90% (defer threshold is >90)', () => {
      setSnapshot(makeMetrics({ audioCpuPercent: 90 }));

      const result: LoadGuardResult = checkEngineReadyForLoad();

      expect(result.allowed).toBe(false);
      expect(result.recommendation).toBe('wait');
    });

    it('should return defer when CPU is 91%', () => {
      setSnapshot(makeMetrics({ audioCpuPercent: 91 }));

      const result: LoadGuardResult = checkEngineReadyForLoad();

      expect(result.allowed).toBe(false);
      expect(result.recommendation).toBe('defer');
    });
  });

  // ------------------------------------------
  // waitForEngineReady
  // ------------------------------------------

  describe('waitForEngineReady', () => {
    it('should return true immediately when engine is already ready', async () => {
      setSnapshot(makeMetrics({ audioCpuPercent: 30 }));

      const result = await waitForEngineReady();

      expect(result).toBe(true);
    });

    it('should delay then recheck for wait recommendation, returning true if recheck passes', async () => {
      // First call: wait recommendation (CPU 85%)
      setSnapshot(makeMetrics({ audioCpuPercent: 85 }));

      const promise = waitForEngineReady();

      // After the first check, the function will call delay(2000)
      // Simulate the snapshot becoming ready after the delay
      setSnapshot(makeMetrics({ audioCpuPercent: 30 }));
      await jest.advanceTimersByTimeAsync(2000);

      const result = await promise;
      expect(result).toBe(true);
    });

    it('should delay then recheck for wait recommendation, returning false if recheck fails', async () => {
      // First call: wait recommendation (CPU 85%)
      setSnapshot(makeMetrics({ audioCpuPercent: 85 }));

      const promise = waitForEngineReady();

      // Snapshot stays bad after the delay
      await jest.advanceTimersByTimeAsync(2000);

      const result = await promise;
      expect(result).toBe(false);
    });

    it('should poll until ready for defer recommendation, returning true', async () => {
      // Initial: defer (CPU 95%)
      setSnapshot(makeMetrics({ audioCpuPercent: 95 }));

      const promise = waitForEngineReady(10000);

      // Advance past the first poll interval (500ms) — still deferred
      await jest.advanceTimersByTimeAsync(500);

      // Second poll — still deferred
      await jest.advanceTimersByTimeAsync(500);

      // Now make the engine ready
      setSnapshot(makeMetrics({ audioCpuPercent: 30 }));

      // Third poll — engine is ready
      await jest.advanceTimersByTimeAsync(500);

      const result = await promise;
      expect(result).toBe(true);
    });

    it('should return false when defer polling times out', async () => {
      // Initial: defer (CPU 95%), and it stays deferred
      setSnapshot(makeMetrics({ audioCpuPercent: 95 }));

      const promise = waitForEngineReady(3000);

      // Advance well past the timeout — engine never becomes ready
      // The loop polls every 500ms, so we advance in increments to let microtasks run
      for (let i = 0; i < 10; i++) {
        await jest.advanceTimersByTimeAsync(500);
      }

      const result = await promise;
      expect(result).toBe(false);
    });

    it('should use the provided timeout for defer polling', async () => {
      setSnapshot(makeMetrics({ audioCpuPercent: 95 }));

      const promise = waitForEngineReady(1500);

      // Advance time in 500ms increments beyond the 1500ms timeout
      for (let i = 0; i < 5; i++) {
        await jest.advanceTimersByTimeAsync(500);
      }

      const result = await promise;
      expect(result).toBe(false);
    });
  });

  // ------------------------------------------
  // getAdaptiveConcurrencyLimit
  // ------------------------------------------

  describe('getAdaptiveConcurrencyLimit', () => {
    it('should return normalLimit unchanged when stress is low', () => {
      mockStressLevel = 'low';

      const result = getAdaptiveConcurrencyLimit(16);

      expect(result).toBe(16);
    });

    it('should return 75% of limit when stress is medium', () => {
      mockStressLevel = 'medium';

      const result = getAdaptiveConcurrencyLimit(16);

      // Math.floor(16 * 0.75) = 12
      expect(result).toBe(12);
    });

    it('should enforce minimum of 6 when stress is medium and limit is very small', () => {
      mockStressLevel = 'medium';

      // Math.floor(6 * 0.75) = 4, but min is 6
      const result = getAdaptiveConcurrencyLimit(6);

      expect(result).toBe(6);
    });

    it('should return 50% of limit when stress is high', () => {
      mockStressLevel = 'high';

      const result = getAdaptiveConcurrencyLimit(16);

      // Math.floor(16 / 2) = 8
      expect(result).toBe(8);
    });

    it('should enforce minimum of 4 when stress is high and limit is very small', () => {
      mockStressLevel = 'high';

      // Math.floor(4 / 2) = 2, but min is 4
      const result = getAdaptiveConcurrencyLimit(4);

      expect(result).toBe(4);
    });

    it('should return 25% of limit when stress is critical', () => {
      mockStressLevel = 'critical';

      const result = getAdaptiveConcurrencyLimit(16);

      // Math.floor(16 / 4) = 4
      expect(result).toBe(4);
    });

    it('should enforce minimum of 2 when stress is critical and limit is very small', () => {
      mockStressLevel = 'critical';

      // Math.floor(4 / 4) = 1, but min is 2
      const result = getAdaptiveConcurrencyLimit(4);

      expect(result).toBe(2);
    });

    it('should handle large normalLimit values correctly', () => {
      mockStressLevel = 'critical';

      const result = getAdaptiveConcurrencyLimit(100);

      // Math.floor(100 / 4) = 25
      expect(result).toBe(25);
    });

    it('should return normalLimit for low stress even when limit is small', () => {
      mockStressLevel = 'low';

      const result = getAdaptiveConcurrencyLimit(1);

      expect(result).toBe(1);
    });
  });

  // ============================================
  // checkPlaybackReady
  // ============================================

  describe('checkPlaybackReady', () => {
    it('returns ready when no metrics are available', () => {
      setSnapshot(null);
      const result: PlaybackReadinessResult = checkPlaybackReady();
      expect(result.ready).toBe(true);
    });

    it('returns ready when CPU is low and no xruns', () => {
      setSnapshot(makeMetrics({ audioCpuPercent: 30, xrunsSinceLastQuery: 0 }));
      const result: PlaybackReadinessResult = checkPlaybackReady();
      expect(result.ready).toBe(true);
    });

    it('blocks playback when xruns are detected', () => {
      setSnapshot(makeMetrics({ audioCpuPercent: 20, xrunsSinceLastQuery: 2 }));
      const result: PlaybackReadinessResult = checkPlaybackReady();
      expect(result.ready).toBe(false);
      expect(result.reason).toContain('underruns');
      expect(result.xrunsSinceLastQuery).toBe(2);
    });

    it('blocks playback when CPU exceeds 70%', () => {
      setSnapshot(makeMetrics({ audioCpuPercent: 75, xrunsSinceLastQuery: 0 }));
      const result: PlaybackReadinessResult = checkPlaybackReady();
      expect(result.ready).toBe(false);
      expect(result.reason).toContain('75%');
      expect(result.cpuPercent).toBe(75);
    });

    it('allows playback at exactly 70% CPU', () => {
      setSnapshot(makeMetrics({ audioCpuPercent: 70, xrunsSinceLastQuery: 0 }));
      const result: PlaybackReadinessResult = checkPlaybackReady();
      expect(result.ready).toBe(true);
    });

    it('prioritises xruns over high CPU in the reason', () => {
      setSnapshot(makeMetrics({ audioCpuPercent: 80, xrunsSinceLastQuery: 5 }));
      const result: PlaybackReadinessResult = checkPlaybackReady();
      expect(result.ready).toBe(false);
      // xruns are checked first
      expect(result.reason).toContain('underruns');
    });
  });

  // ============================================
  // waitForPlaybackReady
  // ============================================

  describe('waitForPlaybackReady', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('returns ready immediately when engine is already settled', async () => {
      setSnapshot(makeMetrics({ audioCpuPercent: 20, xrunsSinceLastQuery: 0 }));
      const promise = waitForPlaybackReady(5000);

      // Flush microtasks
      await Promise.resolve();
      const result = await promise;
      expect(result.ready).toBe(true);
    });

    it('waits and succeeds when engine settles within timeout', async () => {
      // Start with high CPU
      setSnapshot(makeMetrics({ audioCpuPercent: 80, xrunsSinceLastQuery: 0 }));

      const promise = waitForPlaybackReady(5000);

      // After 300ms, CPU settles
      jest.advanceTimersByTime(300);
      await Promise.resolve();
      setSnapshot(makeMetrics({ audioCpuPercent: 30, xrunsSinceLastQuery: 0 }));

      jest.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();

      const result = await promise;
      expect(result.ready).toBe(true);
    });

    it('returns not ready after timeout when engine stays overloaded', async () => {
      // Keep CPU high throughout
      setSnapshot(makeMetrics({ audioCpuPercent: 90, xrunsSinceLastQuery: 0 }));

      const promise = waitForPlaybackReady(1000);

      // Advance past timeout
      for (let i = 0; i < 10; i++) {
        jest.advanceTimersByTime(300);
        await Promise.resolve();
        await Promise.resolve();
      }

      const result = await promise;
      expect(result.ready).toBe(false);
      expect(result.reason).toContain('did not settle');
    });
  });
});
