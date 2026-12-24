/**
 * EngineHealthMonitor - Real-time engine performance monitoring service.
 *
 * Polls engine.getPerformanceMetrics every 2000ms, maintains a rolling
 * window of samples, and computes derived health indicators (stress level,
 * xrun rate, CPU trend). Emits events only on threshold transitions.
 */

import type { EnginePerformanceMetrics } from '../../audio-engine/engine-client';
import { getSharedEngine } from '../../audio-engine/engine-client';
import { getActiveEngineProfile } from './engine-profile';

// ============================================
// Types
// ============================================

export type StressLevel = 'low' | 'medium' | 'high' | 'critical';
export type CpuTrend = 'stable' | 'rising' | 'falling';

export interface TimestampedMetrics {
  metrics: EnginePerformanceMetrics;
  timestamp: number;
}

export interface EngineHealthSnapshot {
  /** Latest raw metrics from the engine */
  metrics: EnginePerformanceMetrics | null;
  /** Derived stress level */
  stressLevel: StressLevel;
  /** Xruns per minute over the rolling window */
  xrunRate: number;
  /** CPU usage trend direction */
  cpuTrend: CpuTrend;
  /** Timestamp of this snapshot */
  timestamp: number;
}

export type HealthEventType = 'stressLevelChanged' | 'xrunDetected';

export interface HealthEvent {
  type: HealthEventType;
  previous?: StressLevel;
  current: StressLevel;
  snapshot: EngineHealthSnapshot;
}

export type HealthEventListener = (event: HealthEvent) => void;

// ============================================
// Thresholds
// ============================================

// S-481: the CPU thresholds are the running engine profile's (`healthPolicy`; the legacy profile's are the
// historical 40 / 65 / 85).

const POLL_INTERVAL_MS = 2000;
const WINDOW_SIZE = 30; // ~60s of samples at 2s intervals

// ============================================
// Service Implementation
// ============================================

export class EngineHealthMonitor {
  private pollingInterval: ReturnType<typeof setInterval> | null = null;
  private samples: TimestampedMetrics[] = [];
  private currentStressLevel: StressLevel = 'low';
  private listeners: Set<HealthEventListener> = new Set();
  private readers: Set<(metrics: EnginePerformanceMetrics) => void> = new Set();
  private lastSnapshot: EngineHealthSnapshot = {
    metrics: null,
    stressLevel: 'low',
    xrunRate: 0,
    cpuTrend: 'stable',
    timestamp: Date.now(),
  };
  /** When true, every poll cycle logs metrics to console (appears in output.log) */
  private playbackActive = false;

  /**
   * Start polling engine metrics.
   */
  startPolling(): void {
    if (this.pollingInterval) {
      return;
    }

    this.pollingInterval = setInterval((): void => {
      void this.poll();
    }, POLL_INTERVAL_MS);

    console.log('[EngineHealthMonitor] Started polling every 2000ms');
  }

  /**
   * Stop polling engine metrics.
   */
  stopPolling(): void {
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval);
      this.pollingInterval = null;
      console.log('[EngineHealthMonitor] Stopped polling');
    }
  }

  /**
   * Register a listener for health events.
   * Returns an unsubscribe function.
   */
  addListener(listener: HealthEventListener): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  /** Calls `reader` with each reading. */
  onMetrics(reader: (metrics: EnginePerformanceMetrics) => void): () => void {
    this.readers.add(reader);
    return (): void => { this.readers.delete(reader); };
  }

  /**
   * Get the latest health snapshot (cached, no RPC call).
   */
  getSnapshot(): EngineHealthSnapshot {
    return this.lastSnapshot;
  }

  /**
   * Get the latest raw metrics (cached, no RPC call).
   */
  getLatestMetrics(): EnginePerformanceMetrics | null {
    return this.lastSnapshot.metrics;
  }

  /**
   * Get the current stress level (cached, no RPC call).
   */
  getStressLevel(): StressLevel {
    return this.currentStressLevel;
  }

  /**
   * Get the full samples timeline (cached, no RPC call).
   * Returns a copy of the rolling window (~60s of timestamped metrics).
   */
  getSamplesTimeline(): TimestampedMetrics[] {
    return [...this.samples];
  }

  /**
   * Check if the monitor is actively polling.
   */
  isPolling(): boolean {
    return this.pollingInterval !== null;
  }

  /**
   * Signal that playback started — enables per-poll console logging of
   * CPU%, xruns, buffer stats so they appear in output.log for post-mortem.
   */
  notifyPlaybackStarted(): void {
    this.playbackActive = true;
  }

  /**
   * Signal that playback stopped — disables per-poll console logging.
   */
  notifyPlaybackStopped(): void {
    this.playbackActive = false;
  }

  /**
   * Whether playback-active logging is currently enabled.
   */
  isPlaybackActive(): boolean {
    return this.playbackActive;
  }

  // ============================================
  // Internal
  // ============================================

  private async poll(): Promise<void> {
    try {
      const engine = await getSharedEngine();
      const result = await engine.getPerformanceMetrics();

      if (!result.ok || !result.data) {
        return; // Silently ignore polling errors
      }

      const metrics = result.data;
      this.addSample(metrics);
      for (const reader of this.readers) reader(metrics);

      const stressLevel = this.computeStressLevel(metrics);
      const xrunRate = this.computeXrunRate();
      const cpuTrend = this.computeCpuTrend();

      const snapshot: EngineHealthSnapshot = {
        metrics,
        stressLevel,
        xrunRate,
        cpuTrend,
        timestamp: Date.now(),
      };

      this.lastSnapshot = snapshot;

      // Log metrics during active playback for post-mortem diagnosis
      if (this.playbackActive) {
        console.log(
          `[EngineHealth] CPU=${metrics.audioCpuPercent.toFixed(1)}% ` +
          `xruns=${metrics.xrunsSinceLastQuery}/${metrics.xrunCount} ` +
          `buf=${metrics.bufferSizeSamples}@${metrics.sampleRate}Hz ` +
          `tracks=${metrics.trackCount} scenes=${metrics.sceneCount} ` +
          `decks=${metrics.decksPlaying} cmdQ=${(metrics.commandQueueUtilization * 100).toFixed(0)}% ` +
          `stress=${stressLevel} trend=${cpuTrend}`
        );
      }

      // Emit events on threshold transitions
      if (stressLevel !== this.currentStressLevel) {
        const previousLevel = this.currentStressLevel;
        this.currentStressLevel = stressLevel;

        this.emit({
          type: 'stressLevelChanged',
          previous: previousLevel,
          current: stressLevel,
          snapshot,
        });
      }

      // Emit xrun event when new xruns are detected
      if (metrics.xrunsSinceLastQuery > 0) {
        this.emit({
          type: 'xrunDetected',
          current: stressLevel,
          snapshot,
        });
      }
    } catch {
      // Silently ignore - engine may not be connected
    }
  }

  private addSample(metrics: EnginePerformanceMetrics): void {
    this.samples.push({ metrics, timestamp: Date.now() });
    if (this.samples.length > WINDOW_SIZE) {
      this.samples.shift();
    }
  }

  private computeStressLevel(metrics: EnginePerformanceMetrics): StressLevel {
    // Any xruns detected → critical
    if (metrics.xrunsSinceLastQuery > 0) {
      return 'critical';
    }

    const policy = getActiveEngineProfile().healthPolicy;
    if (metrics.audioCpuPercent > policy.cpuCriticalPercent) {
      return 'critical';
    }
    if (metrics.audioCpuPercent > policy.cpuHighPercent) {
      return 'high';
    }
    if (metrics.audioCpuPercent > policy.cpuMediumPercent) {
      return 'medium';
    }
    return 'low';
  }

  private computeXrunRate(): number {
    if (this.samples.length < 2) {
      return 0;
    }

    // Sum xrunsSinceLastQuery over the window
    const totalXruns = this.samples.reduce(
      (sum: number, s: TimestampedMetrics): number => sum + s.metrics.xrunsSinceLastQuery,
      0
    );

    // Window duration in minutes
    const windowDurationMs = this.samples.length * POLL_INTERVAL_MS;
    const windowDurationMinutes = windowDurationMs / 60000;

    if (windowDurationMinutes <= 0) {
      return 0;
    }

    return totalXruns / windowDurationMinutes;
  }

  private computeCpuTrend(): CpuTrend {
    if (this.samples.length < 5) {
      return 'stable';
    }

    // Compare average of first half vs second half of window
    const midpoint = Math.floor(this.samples.length / 2);
    const firstHalf = this.samples.slice(0, midpoint);
    const secondHalf = this.samples.slice(midpoint);

    const firstAvg =
      firstHalf.reduce((sum: number, s: TimestampedMetrics): number => sum + s.metrics.audioCpuPercent, 0) /
      firstHalf.length;
    const secondAvg =
      secondHalf.reduce((sum: number, s: TimestampedMetrics): number => sum + s.metrics.audioCpuPercent, 0) /
      secondHalf.length;

    const delta = secondAvg - firstAvg;
    const TREND_THRESHOLD = 5; // 5% change to count as a trend

    if (delta > TREND_THRESHOLD) {
      return 'rising';
    }
    if (delta < -TREND_THRESHOLD) {
      return 'falling';
    }
    return 'stable';
  }

  private emit(event: HealthEvent): void {
    console.log(
      `[EngineHealthMonitor] ${event.type}: ${event.previous ?? 'n/a'} → ${event.current} (CPU: ${event.snapshot.metrics?.audioCpuPercent.toFixed(1)}%)`
    );

    // Persist stress level transitions as structured JSON for post-mortem analysis
    if (event.type === 'stressLevelChanged') {
      try {
        // Lazy import to avoid circular deps at module load time
        const { logMetricsEvent } = require('./metrics-logger') as {
          logMetricsEvent: (event: string, extra?: Record<string, unknown>) => void;
        };
        logMetricsEvent('engine:stressTransition', {
          previous: event.previous ?? 'n/a',
          current: event.current,
        });
      } catch {
        // metrics-logger may not be available yet during startup
      }
    }

    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        console.error('[EngineHealthMonitor] Listener error:', error);
      }
    }
  }
}

// ============================================
// Singleton
// ============================================

let engineHealthMonitorInstance: EngineHealthMonitor | null = null;

export function getEngineHealthMonitor(): EngineHealthMonitor {
  if (!engineHealthMonitorInstance) {
    engineHealthMonitorInstance = new EngineHealthMonitor();
  }
  return engineHealthMonitorInstance;
}

export function resetEngineHealthMonitor(): void {
  if (engineHealthMonitorInstance) {
    engineHealthMonitorInstance.stopPolling();
    engineHealthMonitorInstance = null;
  }
}
