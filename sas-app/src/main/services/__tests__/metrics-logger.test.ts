/**
 * MetricsLogger Tests
 *
 * Tests the logMetricsEvent utility: output structure, null-metrics handling,
 * extra field merging, and graceful degradation when the monitor is unavailable.
 */

import { describe, it, expect, beforeEach, jest, afterEach } from '@jest/globals';

// ============================================
// Mock engine health monitor
// ============================================

const mockGetSnapshot = jest.fn();

jest.mock('../engine-health-monitor', () => ({
  getEngineHealthMonitor: jest.fn().mockReturnValue({
    getSnapshot: mockGetSnapshot,
  }),
}));

import { logMetricsEvent } from '../metrics-logger';
import type { MetricsAnnotatedEvent } from '../metrics-logger';

// ============================================
// Helpers
// ============================================

function createMockSnapshot(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    metrics: {
      audioCpuPercent: 25.5,
      trackCount: 8,
      decksPlaying: 1,
      commandQueueUtilization: 0.15,
    },
    stressLevel: 'low',
    xrunRate: 0,
    cpuTrend: 'stable',
    timestamp: 1700000000000,
    ...overrides,
  };
}

// ============================================
// Tests
// ============================================

describe('MetricsLogger', () => {
  let consoleSpy: jest.SpiedFunction<typeof console.log>;

  beforeEach(() => {
    jest.clearAllMocks();
    consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  describe('logMetricsEvent', () => {
    it('emits a [MetricsEvent] log line with correct structure', () => {
      mockGetSnapshot.mockReturnValue(createMockSnapshot());

      logMetricsEvent('test:event');

      expect(consoleSpy).toHaveBeenCalledTimes(1);
      const logCall = consoleSpy.mock.calls[0][0] as string;
      expect(logCall).toMatch(/^\[MetricsEvent\] /);

      const json = JSON.parse(logCall.replace('[MetricsEvent] ', '')) as MetricsAnnotatedEvent;
      expect(json.event).toBe('test:event');
      expect(json.health.stressLevel).toBe('low');
      expect(json.health.cpuPercent).toBe(25.5);
      expect(json.health.xrunRate).toBe(0);
      expect(json.health.cpuTrend).toBe('stable');
      expect(json.health.trackCount).toBe(8);
      expect(json.health.decksPlaying).toBe(1);
      expect(json.health.queueUtilization).toBe(0.15);
      expect(json.timestamp).toBeDefined();
    });

    it('handles null metrics gracefully', () => {
      mockGetSnapshot.mockReturnValue(createMockSnapshot({ metrics: null }));

      logMetricsEvent('test:nullMetrics');

      const logCall = consoleSpy.mock.calls[0][0] as string;
      const json = JSON.parse(logCall.replace('[MetricsEvent] ', '')) as MetricsAnnotatedEvent;

      expect(json.event).toBe('test:nullMetrics');
      expect(json.health.cpuPercent).toBeNull();
      expect(json.health.trackCount).toBeNull();
      expect(json.health.decksPlaying).toBeNull();
      expect(json.health.queueUtilization).toBeNull();
      // Derived values still come from the snapshot
      expect(json.health.stressLevel).toBe('low');
      expect(json.health.xrunRate).toBe(0);
      expect(json.health.cpuTrend).toBe('stable');
    });

    it('merges extra fields into the output', () => {
      mockGetSnapshot.mockReturnValue(createMockSnapshot());

      logMetricsEvent('test:extras', {
        deckId: 'loop-a',
        durationMs: 1500,
        contentType: 'scene',
      });

      const logCall = consoleSpy.mock.calls[0][0] as string;
      const json = JSON.parse(logCall.replace('[MetricsEvent] ', '')) as MetricsAnnotatedEvent;

      expect(json.event).toBe('test:extras');
      expect(json.deckId).toBe('loop-a');
      expect(json.durationMs).toBe(1500);
      expect(json.contentType).toBe('scene');
    });

    it('includes ISO timestamp in output', () => {
      mockGetSnapshot.mockReturnValue(createMockSnapshot());

      logMetricsEvent('test:timestamp');

      const logCall = consoleSpy.mock.calls[0][0] as string;
      const json = JSON.parse(logCall.replace('[MetricsEvent] ', '')) as MetricsAnnotatedEvent;

      // Verify it's a valid ISO timestamp
      const parsed = new Date(json.timestamp);
      expect(parsed.getTime()).not.toBeNaN();
    });

    it('emits minimal log line when monitor throws', () => {
      mockGetSnapshot.mockImplementation(() => {
        throw new Error('Monitor not initialized');
      });

      logMetricsEvent('test:monitorError', { detail: 'some-context' });

      const logCall = consoleSpy.mock.calls[0][0] as string;
      expect(logCall).toMatch(/^\[MetricsEvent\] /);
      const json = JSON.parse(logCall.replace('[MetricsEvent] ', '')) as Record<string, unknown>;

      expect(json.event).toBe('test:monitorError');
      expect(json.health).toBeNull();
      expect(json.detail).toBe('some-context');
    });

    it('handles empty extra object', () => {
      mockGetSnapshot.mockReturnValue(createMockSnapshot());

      logMetricsEvent('test:emptyExtras', {});

      const logCall = consoleSpy.mock.calls[0][0] as string;
      const json = JSON.parse(logCall.replace('[MetricsEvent] ', '')) as MetricsAnnotatedEvent;
      expect(json.event).toBe('test:emptyExtras');
      expect(json.health.stressLevel).toBe('low');
    });

    it('handles stress levels other than low', () => {
      mockGetSnapshot.mockReturnValue(createMockSnapshot({
        stressLevel: 'critical',
        xrunRate: 30,
        cpuTrend: 'rising',
        metrics: {
          audioCpuPercent: 92,
          trackCount: 16,
          decksPlaying: 2,
          commandQueueUtilization: 0.85,
        },
      }));

      logMetricsEvent('test:highStress');

      const logCall = consoleSpy.mock.calls[0][0] as string;
      const json = JSON.parse(logCall.replace('[MetricsEvent] ', '')) as MetricsAnnotatedEvent;

      expect(json.health.stressLevel).toBe('critical');
      expect(json.health.cpuPercent).toBe(92);
      expect(json.health.xrunRate).toBe(30);
      expect(json.health.cpuTrend).toBe('rising');
      expect(json.health.trackCount).toBe(16);
      expect(json.health.decksPlaying).toBe(2);
      expect(json.health.queueUtilization).toBe(0.85);
    });
  });
});
