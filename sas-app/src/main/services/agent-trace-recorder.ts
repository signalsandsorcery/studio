/**
 * Agent trace recorder — Phase 5D (additive half).
 *
 * Opt-in JSONL logger for the agent-facing
 * `inspect → plan → validate → apply → outcome` loop. When the
 * `SAS_AGENT_TRACE=1` env-flag is set, every recorded event is appended
 * to `~/.signals-and-sorcery/traces/trace-<YYYY-MM-DD>.jsonl`. Without
 * the flag every public function is a no-op — production builds pay no
 * cost beyond a single env read per call.
 *
 * Trace events are tied together by a `runId` returned from
 * `startTrace(intent)`. Composite tools (make_beat, revise_*, etc) call:
 *
 *   const run = startTrace({ intent: 'make a chill lo-fi beat',
 *                            tool: 'make_beat', source: 'cli' });
 *   recordPlanBuilt(run, plan);
 *   recordValidation(run, validationResult);
 *   recordApplyOutcome(run, applyResult);
 *   endTrace(run, { ok: true });
 *
 * The recorder stays a pure module — no top-level state, no
 * imports-with-side-effects. Tests can override the trace directory
 * with `setTraceDirOverride(path)` without monkey-patching `os.homedir`.
 *
 * Phase 6 will harvest these JSONL files to inform plan-builder /
 * validator tuning. Until then the format is intentionally unstable;
 * consumers should treat every record as opaque structured data.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { agentRecordsDirUnder } from '../../shared/paths';
import { randomUUID } from 'crypto';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface TraceRunHandle {
  runId: string;
  startedAt: string;
  intent: string;
  tool: string;
  source: 'cli' | 'mcp' | 'http' | 'workflow' | 'unknown';
}

export interface StartTraceOptions {
  intent: string;
  tool: string;
  source?: TraceRunHandle['source'];
  /** Free-form context the tool wants stamped on every event. */
  context?: Record<string, unknown>;
}

export type TraceEventType =
  | 'run_started'
  | 'plan_built'
  | 'validation'
  | 'apply_outcome'
  | 'run_ended'
  | 'note';

export interface TraceEvent {
  /** Stable across all events emitted from the same run. */
  runId: string;
  /** ISO-8601 wall-clock timestamp. */
  ts: string;
  type: TraceEventType;
  /** Free-form payload — shape depends on `type`. */
  payload: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Configuration / overrides
// ---------------------------------------------------------------------------

const ENV_FLAG = 'SAS_AGENT_TRACE';

let traceDirOverride: string | null = null;

/**
 * Override the trace directory for tests. `null` reverts to the default
 * (`~/.signals-and-sorcery/traces/`). Idempotent.
 */
export function setTraceDirOverride(dir: string | null): void {
  traceDirOverride = dir;
}

/** True when the env-flag is set; recording is otherwise a no-op. */
export function isTraceEnabled(): boolean {
  const v = process.env[ENV_FLAG];
  return v === '1' || v === 'true';
}

/** Resolve the directory we'd write to (test override wins). */
export function getTraceDir(): string {
  return traceDirOverride ?? path.join(agentRecordsDirUnder(os.homedir()), 'traces');
}

/**
 * Daily-rotated file path for today (or a caller-supplied date for tests).
 */
export function getTraceFilePath(date: Date = new Date()): string {
  const yyyymmdd = date.toISOString().slice(0, 10);
  return path.join(getTraceDir(), `trace-${yyyymmdd}.jsonl`);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Begin a trace run. Returns a handle the caller passes to subsequent
 * `record*` calls. When tracing is disabled, still returns a sentinel
 * handle so callers don't need to branch — the record functions check
 * `isTraceEnabled()` themselves.
 */
export function startTrace(opts: StartTraceOptions): TraceRunHandle {
  const handle: TraceRunHandle = {
    runId: `run-${Date.now()}-${randomUUID().slice(0, 8)}`,
    startedAt: new Date().toISOString(),
    intent: opts.intent,
    tool: opts.tool,
    source: opts.source ?? 'unknown',
  };
  appendEvent(handle, {
    runId: handle.runId,
    ts: handle.startedAt,
    type: 'run_started',
    payload: {
      intent: handle.intent,
      tool: handle.tool,
      source: handle.source,
      ...(opts.context ? { context: opts.context } : {}),
    },
  });
  return handle;
}

/**
 * Record a freshly-built plan. Plan body is stored verbatim — the
 * recorder doesn't introspect schema versions.
 */
export function recordPlanBuilt(run: TraceRunHandle, plan: unknown): void {
  appendEvent(run, {
    runId: run.runId,
    ts: new Date().toISOString(),
    type: 'plan_built',
    payload: { plan },
  });
}

/**
 * Record a validation outcome. The standard call-site passes the full
 * `PlanValidationResult` so post-hoc analysis can correlate validator
 * errors with eventual apply success.
 */
export function recordValidation(run: TraceRunHandle, result: unknown): void {
  appendEvent(run, {
    runId: run.runId,
    ts: new Date().toISOString(),
    type: 'validation',
    payload: { result },
  });
}

/**
 * Record an apply outcome — typically a `PlanApplyResult` plus the
 * caller's success/failure summary.
 */
export function recordApplyOutcome(
  run: TraceRunHandle,
  outcome: { ok: boolean; appliedSteps?: number; totalSteps?: number; error?: string; checkpoint?: string },
): void {
  appendEvent(run, {
    runId: run.runId,
    ts: new Date().toISOString(),
    type: 'apply_outcome',
    payload: outcome as unknown as Record<string, unknown>,
  });
}

/** Free-form note for ad-hoc instrumentation. */
export function recordNote(run: TraceRunHandle, note: Record<string, unknown>): void {
  appendEvent(run, {
    runId: run.runId,
    ts: new Date().toISOString(),
    type: 'note',
    payload: note,
  });
}

/** Close the run; subsequent record* calls on the handle still work but
 * are semantically post-run notes. */
export function endTrace(run: TraceRunHandle, summary: { ok: boolean; reason?: string }): void {
  appendEvent(run, {
    runId: run.runId,
    ts: new Date().toISOString(),
    type: 'run_ended',
    payload: {
      ok: summary.ok,
      ...(summary.reason ? { reason: summary.reason } : {}),
      durationMs: Date.now() - Date.parse(run.startedAt),
    },
  });
}

// ---------------------------------------------------------------------------
// Test seam
// ---------------------------------------------------------------------------

/**
 * Read every event for `runId` from today's trace file. Returns an
 * empty array when the file doesn't exist. Used by tests to assert the
 * recorded sequence.
 */
export function readTraceEvents(runId: string, date: Date = new Date()): TraceEvent[] {
  const file = getTraceFilePath(date);
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf-8').split('\n').filter(Boolean);
  const events: TraceEvent[] = [];
  for (const line of lines) {
    try {
      const ev = JSON.parse(line) as TraceEvent;
      if (ev.runId === runId) events.push(ev);
    } catch {
      // Skip malformed lines — rare; could happen if the writer was
      // interrupted mid-flush, but JSONL is line-atomic in practice.
    }
  }
  return events;
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

function appendEvent(_run: TraceRunHandle, event: TraceEvent): void {
  if (!isTraceEnabled()) return;
  try {
    const dir = getTraceDir();
    if (!fs.existsSync(dir)) {
      // Linux: agent traces are private state (0700), as the logs folder.
      fs.mkdirSync(dir, { recursive: true, ...(process.platform === 'linux' ? { mode: 0o700 } : {}) });
    }
    fs.appendFileSync(
      getTraceFilePath(),
      JSON.stringify(event) + '\n',
      { encoding: 'utf-8' },
    );
  } catch (err) {
    // Tracing must never crash the caller. Log to stderr so the failure
    // is visible in `output.log` without aborting the trace's owning
    // workflow.
    // eslint-disable-next-line no-console
    console.warn('[agent-trace-recorder] append failed:', err);
  }
}
