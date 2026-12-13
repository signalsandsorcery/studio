/**
 * S-183 — is a missed engine ping really a dead engine?
 *
 * yapyap (10-02): three health-check pings timed out (2 s each) while the engine was completing
 * every other request normally, and the app restarted a healthy engine — which lost the project
 * (S-182). Two things can fail a ping without the engine being unwell:
 *   - the app's OWN event loop was blocked (a busy main process under load 8–9): the ping's
 *     2 s timer fires in the timers phase BEFORE the I/O phase reads the pong that is already
 *     waiting on the socket;
 *   - the engine's ping socket is merely slow while the shared connection is busy.
 * So the health check asks two questions before it counts a miss:
 *   - did ANYTHING arrive from the engine lately (a response or an event — the shared bridge
 *     notes each one)? Then the process and its IPC are alive;
 *   - did our event loop stall since the last check? Then the miss says nothing about the engine.
 * A genuinely hung engine sends nothing and our loop is fine — it still restarts.
 */
let lastMessageAt: number | null = null;
let now: () => number = Date.now;

/** The shared bridge calls this for every message it receives from the engine. */
export function noteEngineMessage(): void {
  lastMessageAt = now();
}

/** ms since the engine last sent anything over the shared connection, or null (never). */
export function msSinceEngineMessage(): number | null {
  return lastMessageAt === null ? null : now() - lastMessageAt;
}

/**
 * Event-loop lag, measured as timer DRIFT — exactly the effect that fakes a ping timeout (a timer
 * firing late because the loop was busy). perf_hooks' monitorEventLoopDelay did not register a
 * 300 ms synchronous block on this Node build; a 100 ms interval's lateness does.
 */
const SAMPLE_MS = 100;
let sampler: ReturnType<typeof setInterval> | null = null;
let lastTick = 0;
let maxLagMs = 0;

/** The longest event-loop lag (ms) since the last call, then reset. 0 on the first call (it arms the sampler). */
export function takeEventLoopStallMs(): number {
  if (!sampler) {
    lastTick = Date.now();
    sampler = setInterval((): void => {
      const t = Date.now();
      maxLagMs = Math.max(maxLagMs, t - lastTick - SAMPLE_MS);
      lastTick = t;
    }, SAMPLE_MS);
    sampler.unref?.();
    return 0;
  }
  // A block still in progress (no tick since) counts too.
  const pending = Math.max(0, Date.now() - lastTick - SAMPLE_MS);
  const lag = Math.max(maxLagMs, pending);
  maxLagMs = 0;
  return lag;
}

/** Tests: a fake clock; null restores Date.now and forgets everything. */
export function setEngineLivenessForTests(next: { now?: () => number } | null): void {
  now = next?.now ?? Date.now;
  lastMessageAt = null;
  if (sampler) clearInterval(sampler);
  sampler = null;
  maxLagMs = 0;
}
