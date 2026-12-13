/**
 * System Health Tool
 *
 * Answers the open-ended "is the system performing well?" question that has
 * no other path today. Aggregates four data sources into a single readout
 * the agent can paraphrase to the user:
 *
 *   - Audio: xrun count, sample rate, buffer size, latency, device name
 *     (from `engine.getPerformanceMetrics` RPC)
 *   - Engine: reachable + RPC ping latency
 *   - DB: the legacy music database is retired (D-672); reported as such, never probed
 *   - Process: RSS + heap (Node built-ins)
 *
 * The verdict is derived: `unreachable` if the engine doesn't respond,
 * `degraded` on xruns or high RPC latency, otherwise `healthy`. The agent
 * can quote `verdict` directly or read `notes` for human-language hints.
 */

import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import {
  getSharedEngine,
  type EnginePerformanceMetrics,
  type EngineClient,
} from '../../audio-engine/engine-client';

const HIGH_RPC_LATENCY_MS = 50;

interface SystemHealthReport {
  audio: {
    xrunCount: number;
    xrunsSinceLastQuery: number;
    sampleRate: number;
    bufferSizeSamples: number;
    audioCpuPercent: number;
    activeOutputChannels: number;
    deviceName: string | null;
  } | null;
  engine: {
    reachable: boolean;
    lastRpcLatencyMs: number | null;
    uptimeSeconds: number | null;
  };
  /** D-825 (D-499): the engine's audio notices this run (refused / lost / degraded output, a low memory-lock limit). */
  engineNotices: { kind: string; title: string; message: string; at: string }[];
  /** The legacy music database is retired (D-672): projects live in the core's document. Kept for the output contract. */
  db: {
    sizeBytes: null;
    pendingMigrations: 0;
    retired: true;
  };
  process: {
    rssBytes: number;
    heapUsedBytes: number;
    heapTotalBytes: number;
    uptimeSeconds: number;
  };
  verdict: 'healthy' | 'degraded' | 'unreachable';
  notes: string[];
}

async function probeEngine(): Promise<{
  reachable: boolean;
  metrics: EnginePerformanceMetrics | null;
  deviceName: string | null;
  pingLatencyMs: number | null;
  errors: string[];
}> {
  const errors: string[] = [];
  let engine: EngineClient | null = null;
  try {
    engine = await getSharedEngine();
  } catch (e) {
    errors.push(`Could not acquire engine handle: ${e instanceof Error ? e.message : String(e)}`);
    return { reachable: false, metrics: null, deviceName: null, pingLatencyMs: null, errors };
  }

  const pingStart = Date.now();
  let reachable = false;
  try {
    reachable = await engine.ping();
  } catch (e) {
    errors.push(`ping threw: ${e instanceof Error ? e.message : String(e)}`);
  }
  const pingLatencyMs = reachable ? Date.now() - pingStart : null;

  if (!reachable) {
    return { reachable, metrics: null, deviceName: null, pingLatencyMs, errors };
  }

  let metrics: EnginePerformanceMetrics | null = null;
  try {
    const result = await engine.getPerformanceMetrics();
    if (result.ok && result.data) {
      metrics = result.data;
    } else if (result.error) {
      errors.push(`getPerformanceMetrics: ${result.error}`);
    }
  } catch (e) {
    errors.push(`getPerformanceMetrics threw: ${e instanceof Error ? e.message : String(e)}`);
  }

  let deviceName: string | null = null;
  try {
    const dev = await engine.getCurrentAudioDevice();
    if (dev.ok && dev.data) deviceName = dev.data.name ?? null;
  } catch (e) {
    errors.push(`getCurrentAudioDevice threw: ${e instanceof Error ? e.message : String(e)}`);
  }

  return { reachable, metrics, deviceName, pingLatencyMs, errors };
}

/** D-825: the engine's audio notices this run, from the core project session (none if it cannot be read). */
async function engineAudioNotices(): Promise<SystemHealthReport['engineNotices']> {
  try {
    const session = await import('../services/core-project-session');
    return session.currentEngineAudioNotices();
  } catch {
    return [];
  }
}

function buildReport(
  enginePart: Awaited<ReturnType<typeof probeEngine>>,
  engineNotices: SystemHealthReport['engineNotices'] = [],
): SystemHealthReport {
  const mem = process.memoryUsage();
  const notes: string[] = [];

  let verdict: SystemHealthReport['verdict'] = 'healthy';
  if (!enginePart.reachable) {
    verdict = 'unreachable';
    notes.push('Audio engine did not respond to ping; audio metrics unavailable.');
  } else {
    if (enginePart.pingLatencyMs !== null && enginePart.pingLatencyMs > HIGH_RPC_LATENCY_MS) {
      verdict = 'degraded';
      notes.push(`Engine RPC ping took ${enginePart.pingLatencyMs}ms (> ${HIGH_RPC_LATENCY_MS}ms threshold).`);
    }
    if (enginePart.metrics) {
      if (enginePart.metrics.xrunCount > 0) {
        verdict = 'degraded';
        notes.push(
          `Audio dropouts detected: ${enginePart.metrics.xrunCount} xrun(s) total, ${enginePart.metrics.xrunsSinceLastQuery} since last query.`,
        );
      }
      if (enginePart.metrics.audioCpuPercent > 80) {
        verdict = 'degraded';
        notes.push(`Audio CPU is ${enginePart.metrics.audioCpuPercent.toFixed(1)}% (> 80%).`);
      }
    }
  }

  // D-825: what the engine said about its audio output this run, headless (the app also toasts each once).
  for (const n of engineNotices) {
    if (verdict === 'healthy') verdict = 'degraded';
    notes.push(`${n.title}: ${n.message}`);
  }

  for (const err of enginePart.errors) notes.push(err);

  if (notes.length === 0) {
    notes.push('No issues detected.');
  }

  return {
    audio: enginePart.metrics
      ? {
          xrunCount: enginePart.metrics.xrunCount,
          xrunsSinceLastQuery: enginePart.metrics.xrunsSinceLastQuery,
          sampleRate: enginePart.metrics.sampleRate,
          bufferSizeSamples: enginePart.metrics.bufferSizeSamples,
          audioCpuPercent: enginePart.metrics.audioCpuPercent,
          activeOutputChannels: enginePart.metrics.activeOutputChannels,
          deviceName: enginePart.deviceName,
        }
      : null,
    engine: {
      reachable: enginePart.reachable,
      lastRpcLatencyMs: enginePart.pingLatencyMs,
      uptimeSeconds: enginePart.metrics?.uptimeSeconds ?? null,
    },
    engineNotices,
    db: { sizeBytes: null, pendingMigrations: 0, retired: true },
    process: {
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      heapTotalBytes: mem.heapTotal,
      uptimeSeconds: Math.round(process.uptime()),
    },
    verdict,
    notes,
  };
}

export const systemGetHealth: ToolDefinition = {
  name: 'system_get_health',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  cli: {
    command: 'system health',
    examples: ['sas system health', 'sas run system_get_health'],
  },
  description: `Report the app's runtime health: audio xrun count + sample rate + buffer size, engine reachability + RPC ping latency, the engine's audio notices, and process memory. The agent's tool for "is the system performing well?" / "is everything OK?" / "why does this sound choppy?".

WHEN TO USE: User asks about performance, dropouts, slowness, or general system status. Also useful before kicking off a long render when the agent wants to know it has headroom.
WHEN NOT TO USE: To get audio device info — use audio_get_current_device. To list scenes/tracks — use sas_inspect_* or project_document_read.
INPUTS: none.
OUTPUTS: success → { changes: { audio, engine, engineNotices, db, process, verdict, notes } }. \`engineNotices\` lists what the engine said about its audio output this run (an output refused or lost, an output that keeps no clock, a memory-lock limit too low to keep samples ready); each also makes the verdict "degraded" and adds a note. The \`verdict\` is one of "healthy" | "degraded" | "unreachable"; \`notes\` is a short list of human-readable issue summaries (e.g. "Audio dropouts detected: 3 xrun(s)"). Quote them directly in your reply.`,
  inputSchema: {
    type: 'object',
    properties: {},
    required: [],
  },
  outputSchema: {
    type: 'object',
    properties: {
      audio: { type: 'object', description: 'Live audio stats (null if engine unreachable).' },
      engine: { type: 'object', description: 'Engine reachability and ping latency.' },
      engineNotices: { type: 'array', description: "The engine's audio notices this run: { kind, title, message, at }." },
      db: { type: 'object', description: 'Always { sizeBytes: null, pendingMigrations: 0, retired: true }: the legacy music database is retired; projects live in the core document.' },
      process: { type: 'object', description: 'Node process memory + uptime.' },
      verdict: { type: 'string', description: '"healthy" | "degraded" | "unreachable".' },
      notes: { type: 'array', description: 'Human-readable findings; empty for fully healthy systems.' },
    },
    required: ['engine', 'db', 'process', 'verdict', 'notes'],
  },
  async handler(): Promise<OperationResult> {
    const action = 'system_get_health';
    try {
      const enginePart = await probeEngine();
      const report = buildReport(enginePart, await engineAudioNotices());
      return {
        success: true,
        action,
        message: `System verdict: ${report.verdict}`,
        changes: report as unknown as Record<string, unknown>,
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      const remediation = mkRemediation('unknown', { reason: msg });
      return {
        success: false,
        action,
        message: 'system_get_health failed',
        error: msg,
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }
  },
};

export const synthEngineRescan: ToolDefinition = {
  name: 'synth_engine_rescan',
  cli: {
    command: 'system rescan-synths',
    examples: ['sas run synth_engine_rescan'],
  },
  description: `Check for Surge XT again and, when the engine can load it, refresh the plugin list and refill the pre-loaded synth track pool, with no restart. The headless twin of the "Synth sounds aren't ready … click Rescan" notice.

WHEN TO USE: After installing Surge XT mid-session, or when synth tracks are slow to appear and the pool reports it gave up (changes.pool.gaveUp).
INPUTS: none.
OUTPUTS: success → { changes: { installed, loadable, ready, pool: { size, target, gaveUp, waitingForPluginScan, lastLoadError } } }. ready=true when the engine loads Surge XT (the pool, an optimisation, may stay empty). installed=false: Surge XT is not on this machine (install it first); installed=true, loadable=false: the engine could not load it (the message gives its reason).`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const action = 'synth_engine_rescan';
    try {
      const { getSurgeManager } = await import('../surge-manager');
      const r = await getSurgeManager().rescanForSynths();
      // #613 rework (mac-b's finding 2): "ready" only when the engine loads Surge XT and the pool is full, never from
      // the file check; otherwise the cause, in the notice's words.
      const { poolNoticeFor } = await import('../services/track-pool-service');
      const message = r.ready
        ? `Surge XT is ready${r.pool.size > 0 ? `; the synth track pool has ${r.pool.size}/${r.pool.target} tracks` : ''}.`
        : !r.installed
          ? "Surge XT wasn't found. Install it, then run synth_engine_rescan again."
          : poolNoticeFor(true, r.pool.lastLoadError).message.replace('Click Rescan to try again', 'Run synth_engine_rescan to try again');
      return { success: true, action, message, changes: { installed: r.installed, loadable: r.loadable, ready: r.ready, pool: r.pool } };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, action, message: 'synth_engine_rescan failed', error: msg, remediation: mkRemediation('unknown', { reason: msg }) };
    }
  },
};

export const systemTools: ToolDefinition[] = [systemGetHealth, synthEngineRescan];
