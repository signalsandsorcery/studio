/**
 * MetricsLogger - Thin utility for emitting structured performance metric log lines.
 *
 * Reads cached health data from EngineHealthMonitor (no RPC calls) and emits
 * structured JSON log lines tagged with [MetricsEvent]. These are routed to
 * main.log by electron-log for post-mortem analysis.
 */

import type { StressLevel, CpuTrend } from './engine-health-monitor';

export interface MetricsAnnotatedEvent {
  event: string;
  health: {
    stressLevel: StressLevel;
    cpuPercent: number | null;
    xrunRate: number;
    cpuTrend: CpuTrend;
    trackCount: number | null;
    decksPlaying: number | null;
    queueUtilization: number | null;
  };
  timestamp: string;
  [key: string]: unknown;
}

/**
 * Emit a structured metrics-annotated log event.
 *
 * Reads the cached EngineHealthMonitor snapshot (in-memory, sub-microsecond)
 * and merges it with the event name and any extra fields. Output is a single
 * JSON line prefixed with [MetricsEvent] for easy grep.
 */
export function logMetricsEvent(event: string, extra?: Record<string, unknown>): void {
  try {
    // Lazy import to avoid circular deps at module load time
    const { getEngineHealthMonitor } = require('./engine-health-monitor') as {
      getEngineHealthMonitor: () => {
        getSnapshot: () => {
          metrics: {
            audioCpuPercent: number;
            trackCount: number;
            decksPlaying: number;
            commandQueueUtilization: number;
          } | null;
          stressLevel: StressLevel;
          xrunRate: number;
          cpuTrend: CpuTrend;
        };
      };
    };

    const snapshot = getEngineHealthMonitor().getSnapshot();
    const metrics = snapshot.metrics;

    const entry: MetricsAnnotatedEvent = {
      event,
      health: {
        stressLevel: snapshot.stressLevel,
        cpuPercent: metrics?.audioCpuPercent ?? null,
        xrunRate: snapshot.xrunRate,
        cpuTrend: snapshot.cpuTrend,
        trackCount: metrics?.trackCount ?? null,
        decksPlaying: metrics?.decksPlaying ?? null,
        queueUtilization: metrics?.commandQueueUtilization ?? null,
      },
      timestamp: new Date().toISOString(),
      ...extra,
    };

    console.log(`[MetricsEvent] ${JSON.stringify(entry)}`);
  } catch {
    // If the monitor isn't available, emit a minimal log line
    console.log(`[MetricsEvent] ${JSON.stringify({ event, health: null, timestamp: new Date().toISOString(), ...extra })}`);
  }
}
