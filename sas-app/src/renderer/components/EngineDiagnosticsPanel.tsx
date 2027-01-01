/**
 * EngineDiagnosticsPanel - Collapsible panel showing real-time engine health metrics.
 *
 * Only polls IPC when visible. Shows CPU gauge, xrun count, buffer/sample rate,
 * track count, stress level, and RPC latency stats.
 */

import React, { useState, useEffect, useRef, useCallback } from 'react';

// ============================================
// Types (mirrored from main process)
// ============================================

interface EnginePerformanceMetrics {
  audioCpuPercent: number;
  xrunCount: number;
  xrunsSinceLastQuery: number;
  bufferSizeSamples: number;
  sampleRate: number;
  activeOutputChannels: number;
  trackCount: number;
  sceneCount: number;
  commandQueueUtilization: number;
  decksPlaying: number;
  uptimeSeconds: number;
}

interface RpcLatencyStats {
  p50: number;
  p95: number;
  p99: number;
  count: number;
  avgMs: number;
}

type StressLevel = 'low' | 'medium' | 'high' | 'critical';
type CpuTrend = 'stable' | 'rising' | 'falling';

interface HealthMetricsResponse {
  success: boolean;
  error?: string;
  metrics: EnginePerformanceMetrics | null;
  stressLevel: StressLevel;
  xrunRate: number;
  cpuTrend: CpuTrend;
  timestamp: number;
  rpcLatency: RpcLatencyStats;
}

// ============================================
// Styling
// ============================================

const STRESS_COLORS: Record<StressLevel, string> = {
  low: '#6AF2C5',
  medium: '#F2C074',
  high: '#E0A958',
  critical: '#FF5C7A',
};

const TREND_ARROWS: Record<CpuTrend, string> = {
  stable: '-',
  rising: '^',
  falling: 'v',
};

// ============================================
// Component
// ============================================

const POLL_INTERVAL_MS = 3000;

export const EngineDiagnosticsPanel: React.FC = () => {
  const [isOpen, setIsOpen] = useState(false);
  const [data, setData] = useState<HealthMetricsResponse | null>(null);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const fetchMetrics = useCallback(async (): Promise<void> => {
    try {
      const result = await (window as any).electronAPI.engine.getHealthMetrics();
      if (result?.success) {
        setData(result as HealthMetricsResponse);
      }
    } catch {
      // Silently ignore fetch errors
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      void fetchMetrics();
      intervalRef.current = setInterval((): void => {
        void fetchMetrics();
      }, POLL_INTERVAL_MS);
    } else {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
    }

    return (): void => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
    };
  }, [isOpen, fetchMetrics]);

  const metrics = data?.metrics;
  const stressLevel = data?.stressLevel ?? 'low';
  const stressColor = STRESS_COLORS[stressLevel];

  return (
    <div style={{ borderTop: '1px solid #333', fontSize: '11px', fontFamily: 'monospace' }}>
      <button
        onClick={(): void => setIsOpen(!isOpen)}
        style={{
          width: '100%',
          padding: '4px 8px',
          background: 'transparent',
          border: 'none',
          color: '#AAB8C7',
          cursor: 'pointer',
          textAlign: 'left',
          fontSize: '11px',
          fontFamily: 'monospace',
        }}
      >
        {isOpen ? 'v' : '>'} Engine Diagnostics
        {metrics && (
          <span style={{ marginLeft: '8px', color: stressColor }}>
            [{stressLevel.toUpperCase()}] CPU: {metrics.audioCpuPercent.toFixed(1)}%
          </span>
        )}
      </button>

      {isOpen && (
        <div style={{ padding: '4px 8px 8px', color: '#F7FFFB' }}>
          {!metrics ? (
            <div style={{ color: '#AAB8C7' }}>No metrics available (engine not connected)</div>
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '2px 16px' }}>
              {/* CPU */}
              <div>
                CPU:{' '}
                <span style={{ color: stressColor }}>
                  {metrics.audioCpuPercent.toFixed(1)}%
                </span>{' '}
                {TREND_ARROWS[data?.cpuTrend ?? 'stable']}
              </div>
              <div>
                Stress:{' '}
                <span style={{ color: stressColor }}>{stressLevel}</span>
              </div>

              {/* Xruns */}
              <div>
                Xruns: {metrics.xrunCount}
                {metrics.xrunsSinceLastQuery > 0 && (
                  <span style={{ color: '#FF5C7A' }}> (+{metrics.xrunsSinceLastQuery})</span>
                )}
              </div>
              <div>Xrun rate: {(data?.xrunRate ?? 0).toFixed(1)}/min</div>

              {/* Audio */}
              <div>Buffer: {metrics.bufferSizeSamples} samples</div>
              <div>Rate: {(metrics.sampleRate / 1000).toFixed(1)} kHz</div>

              {/* Counts */}
              <div>Tracks: {metrics.trackCount}</div>
              <div>Scenes: {metrics.sceneCount}</div>

              {/* Queue & Decks */}
              <div>Queue: {(metrics.commandQueueUtilization * 100).toFixed(0)}%</div>
              <div>Decks playing: {metrics.decksPlaying}</div>

              {/* Channels & Uptime */}
              <div>Output ch: {metrics.activeOutputChannels}</div>
              <div>Uptime: {formatUptime(metrics.uptimeSeconds)}</div>

              {/* RPC Latency */}
              {data?.rpcLatency && data.rpcLatency.count > 0 && (
                <>
                  <div style={{ gridColumn: '1 / -1', borderTop: '1px solid #444', marginTop: '2px', paddingTop: '2px' }}>
                    RPC latency (p50/p95/p99): {data.rpcLatency.p50.toFixed(0)}
                    /{data.rpcLatency.p95.toFixed(0)}/{data.rpcLatency.p99.toFixed(0)} ms
                    ({data.rpcLatency.count} calls)
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

function formatUptime(seconds: number): string {
  if (seconds < 60) return `${Math.floor(seconds)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return `${h}h ${m}m`;
}
