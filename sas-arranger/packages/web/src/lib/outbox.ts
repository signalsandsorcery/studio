/**
 * Offline-tolerant feedback outbox (blueprint Phase 4): taps enqueue locally
 * and flush in per-draft batches — walking + flaky radio is the design case.
 * Storage-backed (localStorage in the app; any Storage-shaped stub in tests).
 */
export interface OutboxEvent {
  draftId: string;
  block_id: string;
  verdict: 'good' | 'bad' | 'lock' | 'unlock';
  tap_time_seconds?: number;
  queuedAt: number;
}

const KEY = 'arranger-feedback-outbox-v1';

export type FeedbackSender = (
  draftId: string,
  events: Array<Omit<OutboxEvent, 'draftId' | 'queuedAt'>>
) => Promise<void>;

export interface Outbox {
  enqueue(event: Omit<OutboxEvent, 'queuedAt'>): void;
  pending(): OutboxEvent[];
  /** Flush per-draft batches; failed batches stay queued. */
  flush(sender: FeedbackSender): Promise<{ sent: number; remaining: number }>;
}

function read(storage: Storage): OutboxEvent[] {
  try {
    const raw = storage.getItem(KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as OutboxEvent[]) : [];
  } catch {
    return [];
  }
}

function write(storage: Storage, events: OutboxEvent[]): void {
  storage.setItem(KEY, JSON.stringify(events));
}

export function groupByDraft(events: OutboxEvent[]): Map<string, OutboxEvent[]> {
  const groups = new Map<string, OutboxEvent[]>();
  for (const event of events) {
    const list = groups.get(event.draftId) ?? [];
    list.push(event);
    groups.set(event.draftId, list);
  }
  return groups;
}

export function createOutbox(storage: Storage): Outbox {
  let flushing = false;
  return {
    enqueue(event) {
      const events = read(storage);
      events.push({ ...event, queuedAt: Date.now() });
      write(storage, events);
    },
    pending() {
      return read(storage);
    },
    async flush(sender) {
      if (flushing) return { sent: 0, remaining: read(storage).length };
      flushing = true;
      try {
        const events = read(storage);
        const groups = groupByDraft(events);
        const stillQueued: OutboxEvent[] = [];
        let sent = 0;
        for (const [draftId, batch] of groups) {
          try {
            await sender(
              draftId,
              batch.map(({ block_id, verdict, tap_time_seconds }) => ({
                block_id,
                verdict,
                ...(tap_time_seconds !== undefined ? { tap_time_seconds } : {}),
              }))
            );
            sent += batch.length;
          } catch {
            stillQueued.push(...batch); // keep for the next flush
          }
        }
        write(storage, stillQueued);
        return { sent, remaining: stillQueued.length };
      } finally {
        flushing = false;
      }
    },
  };
}
