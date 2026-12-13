/**
 * Engine health policy — decides what the watchdog does with one health
 * sample. Pure module (no electron/socket imports) so the policy is unit
 * testable and readable in one place.
 *
 * Background (2026-06-12, "Diva kills"): the engine answers `system.ping`
 * from a dedicated reader thread and reports `messageThreadStallMs`, how
 * long its message thread has gone without draining IPC. A plugin
 * doing heavy main-thread work (u-he Diva preset scans block 13-30+
 * seconds) makes the engine BUSY, not DEAD. The old watchdog couldn't
 * tell the difference: three missed pings in 30s and it SIGKILLed a
 * healthy engine mid-playback. The policy now is:
 *
 *   - ping unanswered  → engine process unreachable → strike; restart
 *     after `failuresBeforeRestart` consecutive strikes (process death).
 *   - ping OK, stall < STALL_WARN_MS → healthy.
 *   - ping OK, stall ≥ STALL_WARN_MS → busy: log + telemetry, do NOT
 *     restart. Plugin work this long is legitimate.
 *   - ping OK, stall ≥ STALL_RESTART_MS → the message thread has been
 *     wedged far beyond any legitimate plugin operation (true deadlock):
 *     controlled restart.
 *   - engines that predate the stall field report null → treated as
 *     healthy when the ping answers (old behavior, backward compatible).
 */

/** Stall at which we log "engine busy" telemetry but keep waiting. */
export const STALL_WARN_MS = 10_000;

/**
 * Stall at which an alive-but-wedged message thread is treated as a
 * deadlock and restarted. Diva's worst observed scan was ~30s; transition
 * renders pump the loop throughout. Two minutes of a completely undrained
 * message thread means nothing legitimate is in flight.
 */
export const STALL_RESTART_MS = 120_000;

export interface EnginePingResult {
  /** The engine process answered the ping (reader thread alive). */
  alive: boolean;
  /**
   * Milliseconds since the engine's message thread last drained IPC;
   * null when the engine predates the field or the response was
   * unparseable.
   */
  messageThreadStallMs: number | null;
  /** Requests queued for the message thread; null when unavailable. */
  pendingRequests: number | null;
}

export type EngineHealthAction =
  | { kind: 'healthy' }
  | { kind: 'busy'; stallMs: number }
  | { kind: 'stall-restart'; stallMs: number }
  | { kind: 'strike'; consecutiveFailures: number }
  | { kind: 'failure-restart' };

export function evaluateEngineHealth(sample: {
  alive: boolean;
  messageThreadStallMs: number | null;
  /** Consecutive ping failures BEFORE this sample. */
  consecutiveFailures: number;
  failuresBeforeRestart: number;
  stallWarnMs?: number;
  stallRestartMs?: number;
}): EngineHealthAction {
  const stallWarnMs = sample.stallWarnMs ?? STALL_WARN_MS;
  const stallRestartMs = sample.stallRestartMs ?? STALL_RESTART_MS;

  if (sample.alive) {
    const stall = sample.messageThreadStallMs;
    if (stall !== null && stall >= stallRestartMs) {
      return { kind: 'stall-restart', stallMs: stall };
    }
    if (stall !== null && stall >= stallWarnMs) {
      return { kind: 'busy', stallMs: stall };
    }
    return { kind: 'healthy' };
  }

  const failures = sample.consecutiveFailures + 1;
  if (failures >= sample.failuresBeforeRestart) {
    return { kind: 'failure-restart' };
  }
  return { kind: 'strike', consecutiveFailures: failures };
}
