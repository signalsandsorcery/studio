/**
 * EngineLoadGuard - Resource-aware scheduling for heavy engine operations.
 *
 * Reads cached metrics from EngineHealthMonitor (no RPC calls) to decide
 * whether to proceed, wait, or defer heavy operations like scene loading,
 * rendering, and bulk composition.
 */

import { getEngineHealthMonitor } from './engine-health-monitor';
import type { StressLevel } from './engine-health-monitor';

// ============================================
// Types
// ============================================

export type LoadRecommendation = 'proceed' | 'wait' | 'defer';

export interface LoadGuardResult {
  allowed: boolean;
  recommendation: LoadRecommendation;
  waitMs?: number;
  reason?: string;
}

// ============================================
// Thresholds
// ============================================

const CPU_WAIT_THRESHOLD = 80;
const CPU_DEFER_THRESHOLD = 90;
const QUEUE_WAIT_THRESHOLD = 0.5;
const WAIT_DELAY_MS = 2000;
const DEFER_POLL_INTERVAL_MS = 500;
const DEFAULT_DEFER_TIMEOUT_MS = 10000;

/**
 * Playback readiness thresholds — stricter than bulk operations because
 * playback quality degrades rapidly under load (crackles, dropouts).
 */
const PLAYBACK_CPU_BLOCK_THRESHOLD = 70;
const PLAYBACK_SETTLE_CPU_THRESHOLD = 50;
const PLAYBACK_SETTLE_POLL_MS = 300;
const PLAYBACK_SETTLE_TIMEOUT_MS = 5000;

// ============================================
// Guard Functions
// ============================================

/**
 * Check if the engine is ready for a heavy operation.
 * Reads cached metrics — no RPC call.
 */
export function checkEngineReadyForLoad(): LoadGuardResult {
  const monitor = getEngineHealthMonitor();
  const snapshot = monitor.getSnapshot();

  // If no metrics available yet, allow (don't block on missing data)
  if (!snapshot.metrics) {
    return { allowed: true, recommendation: 'proceed' };
  }

  const { audioCpuPercent, xrunsSinceLastQuery, commandQueueUtilization } = snapshot.metrics;

  // CPU > 90% → defer
  if (audioCpuPercent > CPU_DEFER_THRESHOLD) {
    return {
      allowed: false,
      recommendation: 'defer',
      reason: `CPU at ${audioCpuPercent.toFixed(1)}% (threshold: ${CPU_DEFER_THRESHOLD}%)`,
    };
  }

  // Recent xruns → wait
  if (xrunsSinceLastQuery > 0) {
    return {
      allowed: false,
      recommendation: 'wait',
      waitMs: WAIT_DELAY_MS,
      reason: `${xrunsSinceLastQuery} xruns detected since last query`,
    };
  }

  // CPU > 80% → wait
  if (audioCpuPercent > CPU_WAIT_THRESHOLD) {
    return {
      allowed: false,
      recommendation: 'wait',
      waitMs: WAIT_DELAY_MS,
      reason: `CPU at ${audioCpuPercent.toFixed(1)}% (threshold: ${CPU_WAIT_THRESHOLD}%)`,
    };
  }

  // Queue utilization > 50% → wait
  if (commandQueueUtilization > QUEUE_WAIT_THRESHOLD) {
    return {
      allowed: false,
      recommendation: 'wait',
      waitMs: WAIT_DELAY_MS,
      reason: `Command queue at ${(commandQueueUtilization * 100).toFixed(0)}% (threshold: ${QUEUE_WAIT_THRESHOLD * 100}%)`,
    };
  }

  return { allowed: true, recommendation: 'proceed' };
}

/**
 * Wait until the engine is ready for a heavy operation, or timeout.
 * Polls checkEngineReadyForLoad() until it returns 'proceed' or timeout expires.
 *
 * @param timeoutMs Maximum time to wait (default: 10000ms)
 * @returns true if engine became ready, false if timeout
 */
export async function waitForEngineReady(timeoutMs: number = DEFAULT_DEFER_TIMEOUT_MS): Promise<boolean> {
  const check = checkEngineReadyForLoad();

  if (check.allowed) {
    return true;
  }

  if (check.recommendation === 'wait' && check.waitMs) {
    // Simple fixed delay for 'wait' recommendation
    console.log(`[LoadGuard] Waiting ${check.waitMs}ms: ${check.reason}`);
    await delay(check.waitMs);
    return checkEngineReadyForLoad().allowed;
  }

  // 'defer' recommendation — poll until ready or timeout
  console.log(`[LoadGuard] Deferring operation (timeout: ${timeoutMs}ms): ${check.reason}`);
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    await delay(DEFER_POLL_INTERVAL_MS);
    const recheck = checkEngineReadyForLoad();
    if (recheck.allowed) {
      console.log('[LoadGuard] Engine ready, proceeding');
      return true;
    }
  }

  console.warn(`[LoadGuard] Timeout after ${timeoutMs}ms, proceeding anyway`);
  return false;
}

/**
 * Get the recommended concurrency limit based on current engine stress.
 * Returns a reduced limit when the engine is under heavy load.
 *
 * @param normalLimit The default concurrency limit
 * @returns The adjusted concurrency limit
 */
export function getAdaptiveConcurrencyLimit(normalLimit: number): number {
  const monitor = getEngineHealthMonitor();
  const stressLevel: StressLevel = monitor.getStressLevel();

  switch (stressLevel) {
    case 'critical':
      return Math.max(2, Math.floor(normalLimit / 4));
    case 'high':
      return Math.max(4, Math.floor(normalLimit / 2));
    case 'medium':
      return Math.max(6, Math.floor(normalLimit * 0.75));
    case 'low':
    default:
      return normalLimit;
  }
}

// ============================================
// Playback Readiness
// ============================================

export interface PlaybackReadinessResult {
  ready: boolean;
  reason?: string;
  /** When not ready: CPU% at the time of the check */
  cpuPercent?: number;
  /** When not ready: number of xruns detected */
  xrunsSinceLastQuery?: number;
}

/**
 * Check if the engine is ready for playback RIGHT NOW.
 * Stricter than checkEngineReadyForLoad — playback is real-time and
 * cannot tolerate CPU spikes or recent xruns.
 */
export function checkPlaybackReady(): PlaybackReadinessResult {
  const monitor = getEngineHealthMonitor();
  const snapshot = monitor.getSnapshot();

  // No metrics yet — allow (first play after startup)
  if (!snapshot.metrics) {
    return { ready: true };
  }

  const { audioCpuPercent, xrunsSinceLastQuery } = snapshot.metrics;

  // Recent xruns → block playback
  if (xrunsSinceLastQuery > 0) {
    return {
      ready: false,
      reason: `Audio engine experiencing buffer underruns (${xrunsSinceLastQuery} xruns). Please wait a moment.`,
      cpuPercent: audioCpuPercent,
      xrunsSinceLastQuery,
    };
  }

  // CPU too high → block playback
  if (audioCpuPercent > PLAYBACK_CPU_BLOCK_THRESHOLD) {
    return {
      ready: false,
      reason: `Audio engine CPU at ${audioCpuPercent.toFixed(0)}% — too high for clean playback. Please wait for it to settle.`,
      cpuPercent: audioCpuPercent,
      xrunsSinceLastQuery: 0,
    };
  }

  return { ready: true };
}

/**
 * Wait until the engine CPU settles below PLAYBACK_SETTLE_CPU_THRESHOLD
 * and there are no recent xruns, or until timeout.
 *
 * Use this after project load before the first play to avoid crackles.
 *
 * @returns PlaybackReadinessResult — ready:true if engine settled, ready:false with reason if timeout
 */
export async function waitForPlaybackReady(
  timeoutMs: number = PLAYBACK_SETTLE_TIMEOUT_MS,
): Promise<PlaybackReadinessResult> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const monitor = getEngineHealthMonitor();
    const snapshot = monitor.getSnapshot();

    if (snapshot.metrics) {
      const { audioCpuPercent, xrunsSinceLastQuery } = snapshot.metrics;

      if (audioCpuPercent <= PLAYBACK_SETTLE_CPU_THRESHOLD && xrunsSinceLastQuery === 0) {
        console.log(
          `[LoadGuard] Engine settled for playback: CPU=${audioCpuPercent.toFixed(1)}%, 0 xruns`
        );
        return { ready: true };
      }

      console.log(
        `[LoadGuard] Waiting for engine to settle: CPU=${audioCpuPercent.toFixed(1)}% ` +
        `(target <=${PLAYBACK_SETTLE_CPU_THRESHOLD}%), xruns=${xrunsSinceLastQuery}`
      );
    }

    await delay(PLAYBACK_SETTLE_POLL_MS);
  }

  // Timeout — return current state
  const monitor = getEngineHealthMonitor();
  const snapshot = monitor.getSnapshot();
  const cpu = snapshot.metrics?.audioCpuPercent ?? 0;
  const xruns = snapshot.metrics?.xrunsSinceLastQuery ?? 0;

  console.warn(
    `[LoadGuard] Playback readiness timeout after ${timeoutMs}ms — CPU=${cpu.toFixed(1)}%, xruns=${xruns}`
  );

  return {
    ready: false,
    reason: `Engine did not settle within ${(timeoutMs / 1000).toFixed(0)}s (CPU: ${cpu.toFixed(0)}%). Try again in a moment.`,
    cpuPercent: cpu,
    xrunsSinceLastQuery: xruns,
  };
}

// ============================================
// Internal
// ============================================

function delay(ms: number): Promise<void> {
  return new Promise((resolve: () => void): void => {
    setTimeout(resolve, ms);
  });
}
