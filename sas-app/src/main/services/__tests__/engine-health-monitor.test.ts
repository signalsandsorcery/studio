/**
 * EngineHealthMonitor Tests
 *
 * Tests real-time engine performance monitoring: stress level computation,
 * CPU trend detection, xrun rate calculation, event emission, and polling lifecycle.
 */

import { describe, it, expect, beforeEach, jest, afterEach } from '@jest/globals';
import type { EnginePerformanceMetrics } from '../../../audio-engine/engine-client';

// ============================================
// Mock engine
// ============================================

const mockGetPerformanceMetrics = jest.fn();

const mockEngine = {
  getPerformanceMetrics: mockGetPerformanceMetrics,
};

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockResolvedValue(mockEngine as never),
}));

// Mock metrics-logger to prevent side effects from stress transition logging
jest.mock('../metrics-logger', () => ({
  logMetricsEvent: jest.fn(),
}));

import {
  EngineHealthMonitor,
  getEngineHealthMonitor,
  resetEngineHealthMonitor,
} from '../engine-health-monitor';
import type {
  HealthEvent,
  StressLevel,
  EngineHealthSnapshot,
  TimestampedMetrics,
} from '../engine-health-monitor';

// ============================================
// Helpers
// ============================================

function createMetrics(overrides?: Partial<EnginePerformanceMetrics>): EnginePerformanceMetrics {
  return {
    audioCpuPercent: 10,
    xrunCount: 0,
    xrunsSinceLastQuery: 0,
    bufferSizeSamples: 512,
    sampleRate: 44100,
    activeOutputChannels: 2,
    trackCount: 4,
    sceneCount: 2,
    commandQueueUtilization: 0.1,
    decksPlaying: 1,
    uptimeSeconds: 120,
    ...overrides,
  };
}

function mockMetricsResult(metrics: EnginePerformanceMetrics): void {
  mockGetPerformanceMetrics.mockResolvedValue({ ok: true, data: metrics } as never);
}

/**
 * Advance timers to trigger a single poll cycle and flush promises.
 * The poll interval is 2000ms.
 */
async function advanceOnePoll(): Promise<void> {
  jest.advanceTimersByTime(2000);
  // Flush microtasks so the async poll() resolves
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

/**
 * Advance timers for N poll cycles and flush after each.
 */
async function advancePolls(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await advanceOnePoll();
  }
}

// ============================================
// Tests
// ============================================

describe('EngineHealthMonitor', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    resetEngineHealthMonitor();
  });

  afterEach(() => {
    resetEngineHealthMonitor();
    jest.useRealTimers();
  });

  // ============================================
  // Singleton pattern
  // ============================================

  describe('singleton pattern', () => {
    it('getEngineHealthMonitor() returns the same instance on repeated calls', () => {
      const a = getEngineHealthMonitor();
      const b = getEngineHealthMonitor();
      expect(a).toBe(b);
    });

    it('resetEngineHealthMonitor() creates a fresh instance', () => {
      const a = getEngineHealthMonitor();
      resetEngineHealthMonitor();
      const b = getEngineHealthMonitor();
      expect(a).not.toBe(b);
    });

    it('resetEngineHealthMonitor() stops polling on the old instance', () => {
      const monitor = getEngineHealthMonitor();
      monitor.startPolling();
      expect(monitor.isPolling()).toBe(true);

      resetEngineHealthMonitor();
      expect(monitor.isPolling()).toBe(false);
    });
  });

  // ============================================
  // Stress level computation
  // ============================================

  describe('stress level computation', () => {
    it('CPU < 40% => low', async () => {
      const monitor = new EngineHealthMonitor();
      mockMetricsResult(createMetrics({ audioCpuPercent: 20 }));

      monitor.startPolling();
      await advanceOnePoll();
      monitor.stopPolling();

      expect(monitor.getSnapshot().stressLevel).toBe('low');
    });

    it('CPU at 0% => low', async () => {
      const monitor = new EngineHealthMonitor();
      mockMetricsResult(createMetrics({ audioCpuPercent: 0 }));

      monitor.startPolling();
      await advanceOnePoll();
      monitor.stopPolling();

      expect(monitor.getSnapshot().stressLevel).toBe('low');
    });

    it('CPU at exactly 40% => low (threshold is > 40)', async () => {
      const monitor = new EngineHealthMonitor();
      mockMetricsResult(createMetrics({ audioCpuPercent: 40 }));

      monitor.startPolling();
      await advanceOnePoll();
      monitor.stopPolling();

      expect(monitor.getSnapshot().stressLevel).toBe('low');
    });

    it('CPU 40-65% => medium', async () => {
      const monitor = new EngineHealthMonitor();
      mockMetricsResult(createMetrics({ audioCpuPercent: 50 }));

      monitor.startPolling();
      await advanceOnePoll();
      monitor.stopPolling();

      expect(monitor.getSnapshot().stressLevel).toBe('medium');
    });

    it('CPU at exactly 65% => medium (threshold is > 65)', async () => {
      const monitor = new EngineHealthMonitor();
      mockMetricsResult(createMetrics({ audioCpuPercent: 65 }));

      monitor.startPolling();
      await advanceOnePoll();
      monitor.stopPolling();

      expect(monitor.getSnapshot().stressLevel).toBe('medium');
    });

    it('CPU 65-85% => high', async () => {
      const monitor = new EngineHealthMonitor();
      mockMetricsResult(createMetrics({ audioCpuPercent: 75 }));

      monitor.startPolling();
      await advanceOnePoll();
      monitor.stopPolling();

      expect(monitor.getSnapshot().stressLevel).toBe('high');
    });

    it('CPU at exactly 85% => high (threshold is > 85)', async () => {
      const monitor = new EngineHealthMonitor();
      mockMetricsResult(createMetrics({ audioCpuPercent: 85 }));

      monitor.startPolling();
      await advanceOnePoll();
      monitor.stopPolling();

      expect(monitor.getSnapshot().stressLevel).toBe('high');
    });

    it('CPU > 85% => critical', async () => {
      const monitor = new EngineHealthMonitor();
      mockMetricsResult(createMetrics({ audioCpuPercent: 90 }));

      monitor.startPolling();
      await advanceOnePoll();
      monitor.stopPolling();

      expect(monitor.getSnapshot().stressLevel).toBe('critical');
    });

    it('CPU at 100% => critical', async () => {
      const monitor = new EngineHealthMonitor();
      mockMetricsResult(createMetrics({ audioCpuPercent: 100 }));

      monitor.startPolling();
      await advanceOnePoll();
      monitor.stopPolling();

      expect(monitor.getSnapshot().stressLevel).toBe('critical');
    });

    it('any xruns => critical regardless of CPU', async () => {
      const monitor = new EngineHealthMonitor();
      mockMetricsResult(
        createMetrics({ audioCpuPercent: 10, xrunsSinceLastQuery: 1 })
      );

      monitor.startPolling();
      await advanceOnePoll();
      monitor.stopPolling();

      expect(monitor.getSnapshot().stressLevel).toBe('critical');
    });

    it('xruns with low CPU => critical', async () => {
      const monitor = new EngineHealthMonitor();
      mockMetricsResult(
        createMetrics({ audioCpuPercent: 5, xrunsSinceLastQuery: 3 })
      );

      monitor.startPolling();
      await advanceOnePoll();
      monitor.stopPolling();

      expect(monitor.getSnapshot().stressLevel).toBe('critical');
    });
  });

  // ============================================
  // CPU trend computation
  // ============================================

  describe('CPU trend computation', () => {
    it('returns stable when fewer than 5 samples', async () => {
      const monitor = new EngineHealthMonitor();
      mockMetricsResult(createMetrics({ audioCpuPercent: 30 }));

      monitor.startPolling();
      await advancePolls(3); // Only 3 samples
      monitor.stopPolling();

      expect(monitor.getSnapshot().cpuTrend).toBe('stable');
    });

    it('returns stable when CPU is constant', async () => {
      const monitor = new EngineHealthMonitor();
      mockMetricsResult(createMetrics({ audioCpuPercent: 30 }));

      monitor.startPolling();
      await advancePolls(6); // 6 identical samples
      monitor.stopPolling();

      expect(monitor.getSnapshot().cpuTrend).toBe('stable');
    });

    it('returns rising when CPU increases >5% from first to second half', async () => {
      const monitor = new EngineHealthMonitor();

      // First 4 samples: low CPU
      mockMetricsResult(createMetrics({ audioCpuPercent: 20 }));
      monitor.startPolling();
      await advancePolls(4);

      // Next 4 samples: high CPU (delta > 5)
      mockMetricsResult(createMetrics({ audioCpuPercent: 35 }));
      await advancePolls(4);
      monitor.stopPolling();

      expect(monitor.getSnapshot().cpuTrend).toBe('rising');
    });

    it('returns falling when CPU decreases >5% from first to second half', async () => {
      const monitor = new EngineHealthMonitor();

      // First 4 samples: high CPU
      mockMetricsResult(createMetrics({ audioCpuPercent: 35 }));
      monitor.startPolling();
      await advancePolls(4);

      // Next 4 samples: low CPU (delta < -5)
      mockMetricsResult(createMetrics({ audioCpuPercent: 20 }));
      await advancePolls(4);
      monitor.stopPolling();

      expect(monitor.getSnapshot().cpuTrend).toBe('falling');
    });

    it('returns stable when delta is within 5% threshold', async () => {
      const monitor = new EngineHealthMonitor();

      // First 4 samples
      mockMetricsResult(createMetrics({ audioCpuPercent: 30 }));
      monitor.startPolling();
      await advancePolls(4);

      // Next 4 samples: only 3% increase (below threshold)
      mockMetricsResult(createMetrics({ audioCpuPercent: 33 }));
      await advancePolls(4);
      monitor.stopPolling();

      expect(monitor.getSnapshot().cpuTrend).toBe('stable');
    });
  });

  // ============================================
  // Xrun rate computation
  // ============================================

  describe('xrun rate computation', () => {
    it('returns 0 when no xruns are present', async () => {
      const monitor = new EngineHealthMonitor();
      mockMetricsResult(createMetrics({ xrunsSinceLastQuery: 0 }));

      monitor.startPolling();
      await advancePolls(5);
      monitor.stopPolling();

      expect(monitor.getSnapshot().xrunRate).toBe(0);
    });

    it('computes xruns per minute across the rolling window', async () => {
      const monitor = new EngineHealthMonitor();

      // 3 polls with 1 xrun each => 3 total xruns
      // Window = 3 samples * 2000ms = 6000ms = 0.1 minutes
      // Rate = 3 / 0.1 = 30 per minute
      mockMetricsResult(createMetrics({ xrunsSinceLastQuery: 1 }));

      monitor.startPolling();
      await advancePolls(3);
      monitor.stopPolling();

      expect(monitor.getSnapshot().xrunRate).toBe(30);
    });

    it('returns 0 when only 1 sample exists', async () => {
      const monitor = new EngineHealthMonitor();
      mockMetricsResult(createMetrics({ xrunsSinceLastQuery: 5 }));

      monitor.startPolling();
      await advanceOnePoll();
      monitor.stopPolling();

      // Less than 2 samples => 0
      expect(monitor.getSnapshot().xrunRate).toBe(0);
    });

    it('handles mixed xrun and non-xrun samples', async () => {
      const monitor = new EngineHealthMonitor();

      // 2 polls with xruns
      mockMetricsResult(createMetrics({ xrunsSinceLastQuery: 2 }));
      monitor.startPolling();
      await advancePolls(2);

      // 3 polls without xruns
      mockMetricsResult(createMetrics({ xrunsSinceLastQuery: 0 }));
      await advancePolls(3);
      monitor.stopPolling();

      // 5 samples, total xruns = 4
      // Window = 5 * 2000ms = 10000ms = 1/6 minute
      // Rate = 4 / (10/60) = 4 / 0.16667 = 24
      expect(monitor.getSnapshot().xrunRate).toBe(24);
    });
  });

  // ============================================
  // Event emission
  // ============================================

  describe('event emission', () => {
    it('emits stressLevelChanged when stress level transitions', async () => {
      const monitor = new EngineHealthMonitor();
      const events: HealthEvent[] = [];
      monitor.addListener((event: HealthEvent): void => {
        events.push(event);
      });

      // Start low
      mockMetricsResult(createMetrics({ audioCpuPercent: 10 }));
      monitor.startPolling();
      await advanceOnePoll();

      // Transition to medium
      mockMetricsResult(createMetrics({ audioCpuPercent: 50 }));
      await advanceOnePoll();
      monitor.stopPolling();

      const stressEvents = events.filter(
        (e: HealthEvent) => e.type === 'stressLevelChanged'
      );
      expect(stressEvents.length).toBe(1);
      expect(stressEvents[0].previous).toBe('low');
      expect(stressEvents[0].current).toBe('medium');
    });

    it('includes previous and current levels in stressLevelChanged event', async () => {
      const monitor = new EngineHealthMonitor();
      const events: HealthEvent[] = [];
      monitor.addListener((event: HealthEvent): void => {
        events.push(event);
      });

      // Start at medium
      mockMetricsResult(createMetrics({ audioCpuPercent: 50 }));
      monitor.startPolling();
      await advanceOnePoll();

      // Jump to critical
      mockMetricsResult(createMetrics({ audioCpuPercent: 90 }));
      await advanceOnePoll();
      monitor.stopPolling();

      const stressEvents = events.filter(
        (e: HealthEvent) => e.type === 'stressLevelChanged'
      );
      // First event: low -> medium (initial state is 'low')
      expect(stressEvents[0].previous).toBe('low');
      expect(stressEvents[0].current).toBe('medium');

      // Second event: medium -> critical
      expect(stressEvents[1].previous).toBe('medium');
      expect(stressEvents[1].current).toBe('critical');
    });

    it('does NOT emit stressLevelChanged when stress level stays the same', async () => {
      const monitor = new EngineHealthMonitor();
      const events: HealthEvent[] = [];
      monitor.addListener((event: HealthEvent): void => {
        events.push(event);
      });

      // Two consecutive polls at same CPU level
      mockMetricsResult(createMetrics({ audioCpuPercent: 50 }));
      monitor.startPolling();
      await advanceOnePoll();
      await advanceOnePoll();
      monitor.stopPolling();

      const stressEvents = events.filter(
        (e: HealthEvent) => e.type === 'stressLevelChanged'
      );
      // Only one transition: low -> medium (on the first poll)
      expect(stressEvents.length).toBe(1);
    });

    it('emits xrunDetected when xrunsSinceLastQuery > 0', async () => {
      const monitor = new EngineHealthMonitor();
      const events: HealthEvent[] = [];
      monitor.addListener((event: HealthEvent): void => {
        events.push(event);
      });

      mockMetricsResult(createMetrics({ xrunsSinceLastQuery: 2 }));
      monitor.startPolling();
      await advanceOnePoll();
      monitor.stopPolling();

      const xrunEvents = events.filter(
        (e: HealthEvent) => e.type === 'xrunDetected'
      );
      expect(xrunEvents.length).toBe(1);
      expect(xrunEvents[0].current).toBe('critical');
    });

    it('does NOT emit xrunDetected when xrunsSinceLastQuery is 0', async () => {
      const monitor = new EngineHealthMonitor();
      const events: HealthEvent[] = [];
      monitor.addListener((event: HealthEvent): void => {
        events.push(event);
      });

      mockMetricsResult(createMetrics({ xrunsSinceLastQuery: 0 }));
      monitor.startPolling();
      await advanceOnePoll();
      monitor.stopPolling();

      const xrunEvents = events.filter(
        (e: HealthEvent) => e.type === 'xrunDetected'
      );
      expect(xrunEvents.length).toBe(0);
    });

    it('emits xrunDetected on each poll with xruns', async () => {
      const monitor = new EngineHealthMonitor();
      const events: HealthEvent[] = [];
      monitor.addListener((event: HealthEvent): void => {
        events.push(event);
      });

      mockMetricsResult(createMetrics({ xrunsSinceLastQuery: 1 }));
      monitor.startPolling();
      await advancePolls(3);
      monitor.stopPolling();

      const xrunEvents = events.filter(
        (e: HealthEvent) => e.type === 'xrunDetected'
      );
      expect(xrunEvents.length).toBe(3);
    });

    it('addListener returns an unsubscribe function', async () => {
      const monitor = new EngineHealthMonitor();
      const events: HealthEvent[] = [];
      const unsubscribe = monitor.addListener((event: HealthEvent): void => {
        events.push(event);
      });

      // Trigger one event
      mockMetricsResult(createMetrics({ audioCpuPercent: 50 }));
      monitor.startPolling();
      await advanceOnePoll();

      // Unsubscribe
      unsubscribe();

      // Trigger another transition - should not be received
      mockMetricsResult(createMetrics({ audioCpuPercent: 90 }));
      await advanceOnePoll();
      monitor.stopPolling();

      const stressEvents = events.filter(
        (e: HealthEvent) => e.type === 'stressLevelChanged'
      );
      // Only the first transition (low -> medium), not the second (medium -> critical)
      expect(stressEvents.length).toBe(1);
    });

    it('snapshot in event contains correct data', async () => {
      const monitor = new EngineHealthMonitor();
      const events: HealthEvent[] = [];
      monitor.addListener((event: HealthEvent): void => {
        events.push(event);
      });

      const metrics = createMetrics({ audioCpuPercent: 50 });
      mockMetricsResult(metrics);
      monitor.startPolling();
      await advanceOnePoll();
      monitor.stopPolling();

      expect(events.length).toBeGreaterThan(0);
      const snapshot: EngineHealthSnapshot = events[0].snapshot;
      expect(snapshot.metrics).toEqual(metrics);
      expect(snapshot.stressLevel).toBe('medium');
      expect(typeof snapshot.timestamp).toBe('number');
    });
  });

  // ============================================
  // Polling lifecycle
  // ============================================

  describe('polling lifecycle', () => {
    it('startPolling() begins interval polling', async () => {
      const monitor = new EngineHealthMonitor();
      mockMetricsResult(createMetrics({ audioCpuPercent: 10 }));

      expect(monitor.isPolling()).toBe(false);
      monitor.startPolling();
      expect(monitor.isPolling()).toBe(true);

      await advanceOnePoll();
      expect(mockGetPerformanceMetrics).toHaveBeenCalledTimes(1);

      await advanceOnePoll();
      expect(mockGetPerformanceMetrics).toHaveBeenCalledTimes(2);

      monitor.stopPolling();
    });

    it('stopPolling() clears the interval', async () => {
      const monitor = new EngineHealthMonitor();
      mockMetricsResult(createMetrics({ audioCpuPercent: 10 }));

      monitor.startPolling();
      await advanceOnePoll();
      expect(mockGetPerformanceMetrics).toHaveBeenCalledTimes(1);

      monitor.stopPolling();
      expect(monitor.isPolling()).toBe(false);

      // Further timer advances should not trigger more calls
      await advancePolls(3);
      expect(mockGetPerformanceMetrics).toHaveBeenCalledTimes(1);
    });

    it('isPolling() returns correct state', () => {
      const monitor = new EngineHealthMonitor();

      expect(monitor.isPolling()).toBe(false);
      monitor.startPolling();
      expect(monitor.isPolling()).toBe(true);
      monitor.stopPolling();
      expect(monitor.isPolling()).toBe(false);
    });

    it('calling startPolling() twice does not create duplicate intervals', async () => {
      const monitor = new EngineHealthMonitor();
      mockMetricsResult(createMetrics({ audioCpuPercent: 10 }));

      monitor.startPolling();
      monitor.startPolling(); // Should be a no-op

      await advanceOnePoll();
      // Should only poll once, not twice
      expect(mockGetPerformanceMetrics).toHaveBeenCalledTimes(1);

      monitor.stopPolling();
    });

    it('stopPolling() when not polling is a no-op', () => {
      const monitor = new EngineHealthMonitor();
      // Should not throw
      expect(() => monitor.stopPolling()).not.toThrow();
      expect(monitor.isPolling()).toBe(false);
    });

    it('silently handles engine connection failures', async () => {
      const monitor = new EngineHealthMonitor();
      mockGetPerformanceMetrics.mockRejectedValue(new Error('Connection refused') as never);

      monitor.startPolling();
      // Should not throw
      await advanceOnePoll();

      // Snapshot should remain at defaults
      expect(monitor.getSnapshot().metrics).toBeNull();
      expect(monitor.getSnapshot().stressLevel).toBe('low');

      monitor.stopPolling();
    });

    it('silently handles non-ok results from engine', async () => {
      const monitor = new EngineHealthMonitor();
      mockGetPerformanceMetrics.mockResolvedValue({ ok: false, error: 'timeout' } as never);

      monitor.startPolling();
      await advanceOnePoll();

      // Snapshot should remain at defaults
      expect(monitor.getSnapshot().metrics).toBeNull();
      expect(monitor.getSnapshot().stressLevel).toBe('low');

      monitor.stopPolling();
    });

    it('resumes polling after a transient failure', async () => {
      const monitor = new EngineHealthMonitor();

      // First poll fails
      mockGetPerformanceMetrics.mockRejectedValueOnce(new Error('transient') as never);

      monitor.startPolling();
      await advanceOnePoll();
      expect(monitor.getSnapshot().metrics).toBeNull();

      // Second poll succeeds
      mockMetricsResult(createMetrics({ audioCpuPercent: 50 }));
      await advanceOnePoll();
      expect(monitor.getSnapshot().stressLevel).toBe('medium');

      monitor.stopPolling();
    });
  });

  // ============================================
  // Snapshot access
  // ============================================

  describe('snapshot access', () => {
    it('getSnapshot() returns default snapshot before any polling', () => {
      const monitor = new EngineHealthMonitor();
      const snapshot: EngineHealthSnapshot = monitor.getSnapshot();

      expect(snapshot.metrics).toBeNull();
      expect(snapshot.stressLevel).toBe('low');
      expect(snapshot.xrunRate).toBe(0);
      expect(snapshot.cpuTrend).toBe('stable');
      expect(typeof snapshot.timestamp).toBe('number');
    });

    it('getSnapshot() returns last computed snapshot after polling', async () => {
      const monitor = new EngineHealthMonitor();
      const metrics = createMetrics({ audioCpuPercent: 75 });
      mockMetricsResult(metrics);

      monitor.startPolling();
      await advanceOnePoll();
      monitor.stopPolling();

      const snapshot: EngineHealthSnapshot = monitor.getSnapshot();
      expect(snapshot.metrics).toEqual(metrics);
      expect(snapshot.stressLevel).toBe('high');
    });

    it('getLatestMetrics() returns null before any polling', () => {
      const monitor = new EngineHealthMonitor();
      expect(monitor.getLatestMetrics()).toBeNull();
    });

    it('getLatestMetrics() returns raw metrics after polling', async () => {
      const monitor = new EngineHealthMonitor();
      const metrics = createMetrics({ audioCpuPercent: 50, trackCount: 8 });
      mockMetricsResult(metrics);

      monitor.startPolling();
      await advanceOnePoll();
      monitor.stopPolling();

      expect(monitor.getLatestMetrics()).toEqual(metrics);
    });

    it('getStressLevel() returns current stress level', async () => {
      const monitor = new EngineHealthMonitor();

      expect(monitor.getStressLevel()).toBe('low');

      mockMetricsResult(createMetrics({ audioCpuPercent: 75 }));
      monitor.startPolling();
      await advanceOnePoll();
      monitor.stopPolling();

      expect(monitor.getStressLevel()).toBe('high');
    });

    it('getSnapshot() updates on each poll', async () => {
      const monitor = new EngineHealthMonitor();

      mockMetricsResult(createMetrics({ audioCpuPercent: 20 }));
      monitor.startPolling();
      await advanceOnePoll();
      expect(monitor.getSnapshot().stressLevel).toBe('low');

      mockMetricsResult(createMetrics({ audioCpuPercent: 90 }));
      await advanceOnePoll();
      expect(monitor.getSnapshot().stressLevel).toBe('critical');

      monitor.stopPolling();
    });
  });

  // ============================================
  // Edge cases
  // ============================================

  describe('edge cases', () => {
    it('handles multiple stress level transitions in sequence', async () => {
      const monitor = new EngineHealthMonitor();
      const transitions: Array<{ from: StressLevel | undefined; to: StressLevel }> = [];
      monitor.addListener((event: HealthEvent): void => {
        if (event.type === 'stressLevelChanged') {
          transitions.push({ from: event.previous, to: event.current });
        }
      });

      monitor.startPolling();

      // low -> medium
      mockMetricsResult(createMetrics({ audioCpuPercent: 50 }));
      await advanceOnePoll();

      // medium -> high
      mockMetricsResult(createMetrics({ audioCpuPercent: 75 }));
      await advanceOnePoll();

      // high -> critical
      mockMetricsResult(createMetrics({ audioCpuPercent: 90 }));
      await advanceOnePoll();

      // critical -> low
      mockMetricsResult(createMetrics({ audioCpuPercent: 10 }));
      await advanceOnePoll();

      monitor.stopPolling();

      expect(transitions).toEqual([
        { from: 'low', to: 'medium' },
        { from: 'medium', to: 'high' },
        { from: 'high', to: 'critical' },
        { from: 'critical', to: 'low' },
      ]);
    });

    it('listener errors do not break other listeners', async () => {
      const monitor = new EngineHealthMonitor();
      const events: HealthEvent[] = [];

      // First listener throws
      monitor.addListener((): void => {
        throw new Error('Listener exploded');
      });

      // Second listener should still receive events
      monitor.addListener((event: HealthEvent): void => {
        events.push(event);
      });

      mockMetricsResult(createMetrics({ audioCpuPercent: 50 }));
      monitor.startPolling();
      await advanceOnePoll();
      monitor.stopPolling();

      expect(events.length).toBeGreaterThan(0);
    });

    it('both stressLevelChanged and xrunDetected can fire on same poll', async () => {
      const monitor = new EngineHealthMonitor();
      const events: HealthEvent[] = [];
      monitor.addListener((event: HealthEvent): void => {
        events.push(event);
      });

      // xruns on first poll with low CPU triggers both:
      // - stressLevelChanged (low -> critical because of xruns)
      // - xrunDetected
      mockMetricsResult(createMetrics({ audioCpuPercent: 10, xrunsSinceLastQuery: 1 }));
      monitor.startPolling();
      await advanceOnePoll();
      monitor.stopPolling();

      const types = events.map((e: HealthEvent) => e.type);
      expect(types).toContain('stressLevelChanged');
      expect(types).toContain('xrunDetected');
    });
  });

  // ============================================
  // getSamplesTimeline
  // ============================================

  describe('getSamplesTimeline', () => {
    it('returns empty array before any polling', () => {
      const monitor = new EngineHealthMonitor();
      expect(monitor.getSamplesTimeline()).toEqual([]);
    });

    it('returns timestamped metrics after polling', async () => {
      const monitor = new EngineHealthMonitor();
      const metrics = createMetrics({ audioCpuPercent: 30 });
      mockMetricsResult(metrics);

      monitor.startPolling();
      await advanceOnePoll();
      monitor.stopPolling();

      const timeline: TimestampedMetrics[] = monitor.getSamplesTimeline();
      expect(timeline.length).toBe(1);
      expect(timeline[0].metrics).toEqual(metrics);
      expect(typeof timeline[0].timestamp).toBe('number');
    });

    it('returns a copy (mutations do not affect internal state)', async () => {
      const monitor = new EngineHealthMonitor();
      mockMetricsResult(createMetrics({ audioCpuPercent: 30 }));

      monitor.startPolling();
      await advanceOnePoll();
      monitor.stopPolling();

      const timeline1 = monitor.getSamplesTimeline();
      timeline1.push({ metrics: createMetrics({ audioCpuPercent: 99 }), timestamp: 0 });

      const timeline2 = monitor.getSamplesTimeline();
      expect(timeline2.length).toBe(1); // Not affected by external push
    });

    it('accumulates samples across multiple polls', async () => {
      const monitor = new EngineHealthMonitor();
      mockMetricsResult(createMetrics({ audioCpuPercent: 10 }));

      monitor.startPolling();
      await advancePolls(5);
      monitor.stopPolling();

      const timeline = monitor.getSamplesTimeline();
      expect(timeline.length).toBe(5);
      for (const entry of timeline) {
        expect(entry.metrics.audioCpuPercent).toBe(10);
        expect(typeof entry.timestamp).toBe('number');
      }
    });

    it('respects the rolling window size (30 samples max)', async () => {
      const monitor = new EngineHealthMonitor();
      mockMetricsResult(createMetrics({ audioCpuPercent: 20 }));

      monitor.startPolling();
      await advancePolls(35); // Exceed window size
      monitor.stopPolling();

      const timeline = monitor.getSamplesTimeline();
      expect(timeline.length).toBe(30); // WINDOW_SIZE
    });
  });

  // ============================================
  // Playback-active logging
  // ============================================

  describe('playback-active logging', () => {
    it('notifyPlaybackStarted / notifyPlaybackStopped toggle the flag', () => {
      const monitor = new EngineHealthMonitor();
      expect(monitor.isPlaybackActive()).toBe(false);

      monitor.notifyPlaybackStarted();
      expect(monitor.isPlaybackActive()).toBe(true);

      monitor.notifyPlaybackStopped();
      expect(monitor.isPlaybackActive()).toBe(false);
    });

    it('logs metrics to console during active playback', async () => {
      const monitor = new EngineHealthMonitor();
      mockMetricsResult(createMetrics({ audioCpuPercent: 25, xrunCount: 3, xrunsSinceLastQuery: 1 }));

      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      monitor.notifyPlaybackStarted();
      monitor.startPolling();
      await advanceOnePoll();
      monitor.stopPolling();

      const engineHealthLogs = logSpy.mock.calls.filter(
        (c: unknown[]) => typeof c[0] === 'string' && (c[0] as string).startsWith('[EngineHealth]')
      );
      expect(engineHealthLogs.length).toBeGreaterThanOrEqual(1);
      expect(engineHealthLogs[0][0]).toContain('CPU=25.0%');
      expect(engineHealthLogs[0][0]).toContain('xruns=1/3');

      logSpy.mockRestore();
    });

    it('does NOT log metrics when playback is inactive', async () => {
      const monitor = new EngineHealthMonitor();
      mockMetricsResult(createMetrics({ audioCpuPercent: 10 }));

      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      // playback NOT started
      monitor.startPolling();
      await advanceOnePoll();
      monitor.stopPolling();

      const engineHealthLogs = logSpy.mock.calls.filter(
        (c: unknown[]) => typeof c[0] === 'string' && (c[0] as string).startsWith('[EngineHealth]')
      );
      expect(engineHealthLogs.length).toBe(0);

      logSpy.mockRestore();
    });
  });
});
