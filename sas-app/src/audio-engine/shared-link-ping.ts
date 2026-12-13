/**
 * S-327 (O0, D-137) — the engine health ping rides the SHARED engine connection.
 *
 * Before: two health timers (AudioEngineManager every 10 s, ConnectionManager every 5 s) each opened a fresh
 * TCP socket per ping — 198 connect/disconnect pairs in one session (S256 #7), the S-211 socket class. The
 * engine answers `system.ping` on its READER thread for any client, so the app's one long-lived connection
 * reports liveness just as well — even while a long handler holds the message thread (the pong carries
 * `messageThreadStallMs`, exactly as before).
 *
 * This module is the seam between the two halves: the shared client (engine-client.ts) registers how to
 * ping over its live link, and AudioEngineManager asks without importing the client (no cycle, and its
 * suites never load the engine client). No registered pinger, no live link, or a link to another port all
 * answer `no-link`; the manager then falls back to the fresh-socket ping it always had.
 */

/** What the engine's reader thread reports with its pong. */
export interface SharedLinkPong {
  /** ms since the engine's message thread last drained IPC (null: an engine that predates the field). */
  messageThreadStallMs: number | null;
  /** Requests queued for the message thread (null: unavailable). */
  pendingRequests: number | null;
}

export type SharedLinkPingOutcome =
  /** The engine answered over the shared link: alive. */
  | { kind: 'answered'; pong: SharedLinkPong }
  /** Sent on a live link, unanswered within the budget (or the link failed mid-ping). Proves nothing alone. */
  | { kind: 'missed' }
  /** There is no live shared link to that port right now (startup, a drop, a restart): nothing was sent. */
  | { kind: 'no-link' };

export type SharedLinkPinger = (port: number, timeoutMs: number) => Promise<SharedLinkPingOutcome>;

let pinger: SharedLinkPinger | null = null;

/** The shared client registers (or, with null, withdraws) its pinger. */
export function setSharedLinkPinger(next: SharedLinkPinger | null): void {
  pinger = next;
}

/** Ping over the shared engine link to `port`. Never throws: a failure is `missed` or `no-link`. */
export async function pingOverSharedLink(port: number, timeoutMs: number): Promise<SharedLinkPingOutcome> {
  if (!pinger) return { kind: 'no-link' };
  try {
    return await pinger(port, timeoutMs);
  } catch {
    return { kind: 'missed' };
  }
}
