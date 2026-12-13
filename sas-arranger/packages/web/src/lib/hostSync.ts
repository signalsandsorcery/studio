/**
 * Host sync state — what the DESKTOP APP's SYNC button is doing right now.
 *
 * When the SPA runs embedded (see embed.ts), the host posts
 * 'sas-arranger:sync-state' {phase, message} every time its push phase
 * changes (and in reply to every token-request, so a late-booting frame
 * still learns the current state). The freshness banner uses it to speak
 * in the same voice as the SYNC button two inches above it: "press SYNC
 * above" when idle, "syncing — rendering 3/12 layers" while it runs.
 *
 * Pure half only: validates raw postMessage payloads and exposes a
 * useSyncExternalStore-shaped snapshot. Wiring to window lives in embed.ts.
 *
 * Skew-safe by construction: a host that never posts this message leaves
 * the snapshot null, and the banner falls back to the plain embedded copy.
 * Identical reposts keep the same snapshot reference and do not notify.
 */

export type HostSyncPhase = 'idle' | 'armed' | 'running' | 'blocked' | 'failed';

const PHASES: ReadonlySet<string> = new Set<HostSyncPhase>([
  'idle',
  'armed',
  'running',
  'blocked',
  'failed',
]);

export interface HostSyncState {
  phase: HostSyncPhase;
  /** The host's own status-line text for this phase (progress, failure detail). */
  message: string | null;
}

export interface HostSyncStore {
  /** Feed a raw postMessage payload; anything that is not a valid
   *  'sas-arranger:sync-state' message is ignored. */
  accept(data: unknown): void;
  subscribe(listener: () => void): () => void;
  getSnapshot(): HostSyncState | null;
}

function isPhase(value: unknown): value is HostSyncPhase {
  return typeof value === 'string' && PHASES.has(value);
}

export function createHostSyncStore(): HostSyncStore {
  let snapshot: HostSyncState | null = null;
  const listeners = new Set<() => void>();

  return {
    accept(data: unknown): void {
      if (typeof data !== 'object' || data === null) return;
      const message = data as { type?: unknown; phase?: unknown; message?: unknown };
      if (message.type !== 'sas-arranger:sync-state') return;
      if (!isPhase(message.phase)) return;
      const next: HostSyncState = {
        phase: message.phase,
        message:
          typeof message.message === 'string' && message.message.length > 0
            ? message.message
            : null,
      };
      if (snapshot && snapshot.phase === next.phase && snapshot.message === next.message) {
        return; // identical repost — same reference, no notification
      }
      snapshot = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot(): HostSyncState | null {
      return snapshot;
    },
  };
}
