/**
 * DomainEventBus — in-process relay for typed domain events.
 *
 * Tool handlers return `events: DomainEvent[]` in their OperationResult.
 * ToolRegistry.execute() forwards those events to this bus.
 * Subscribers (api-server for SSE, main process for IPC relay) listen here.
 *
 * See Section 22 of docs-ai-planning/ai-orchestration-design.md for the full
 * rationale. Minimal implementation for the Phase 1a pilot — no JobManager
 * coupling yet (that arrives with composite tools in Phase 4).
 */

import type { DomainEvent, DomainEventType } from '../../shared/types/domain-events';
import { actorFromProvenance } from '../../shared/types/actor';
import { EventStream } from './event-stream';
import { currentIntentStamp } from './execute-context';

export type DomainEventListener = (event: DomainEvent) => void;

export class DomainEventBus {
  private static instance: DomainEventBus | null = null;

  /** Listeners subscribed to every event (SSE + IPC relays use this) */
  private anyListeners: Set<DomainEventListener> = new Set();

  /** Listeners subscribed to a specific event type */
  private typedListeners: Map<DomainEventType, Set<DomainEventListener>> = new Map();

  static getInstance(): DomainEventBus {
    if (!DomainEventBus.instance) {
      DomainEventBus.instance = new DomainEventBus();
    }
    return DomainEventBus.instance;
  }

  /**
   * Emit a single event. Listener errors are caught to avoid cross-contamination.
   *
   * S-387: every event leaves the bus with a stream `seq` (the one ordered stream, `EventStream`) and an `actor`
   * (the registry stamps the real one; direct emitters that only set `provenance` get its lifted Actor). Listeners
   * receive the stamped copy; the caller's object is not mutated.
   */
  emit(raw: DomainEvent): void {
    // S-390: an event emitted directly (not returned through the registry) inside an intent — a tool's, a ui.*
    // command's, or a user IPC mutation's (services/user-intent.ts) — carries that intent; its actor is the
    // intent's when the provenance matches (a direct emitter that names another provenance keeps its own).
    const stamp = raw.intentId === undefined || raw.actor === undefined ? currentIntentStamp() : undefined;
    const event: DomainEvent =
      raw.seq !== undefined && raw.actor !== undefined && (raw.intentId !== undefined || stamp === undefined)
        ? raw
        : {
            ...raw,
            seq: raw.seq ?? EventStream.getInstance().nextSeq(),
            actor:
              raw.actor ??
              (stamp !== undefined && (raw.provenance ?? 'system') === stamp.provenance ? stamp.actor : actorFromProvenance(raw.provenance ?? 'system')),
            ...(raw.intentId === undefined && stamp !== undefined ? { intentId: stamp.intentId } : {}),
          };
    for (const listener of this.anyListeners) {
      try {
        listener(event);
      } catch (err) {
        console.error('[DomainEventBus] any-listener threw:', err);
      }
    }
    const typed = this.typedListeners.get(event.type);
    if (typed) {
      for (const listener of typed) {
        try {
          listener(event);
        } catch (err) {
          console.error(`[DomainEventBus] ${event.type} listener threw:`, err);
        }
      }
    }
  }

  /** Emit a batch of events. Used by ToolRegistry to relay OperationResult.events. */
  emitAll(events: readonly DomainEvent[]): void {
    for (const event of events) {
      this.emit(event);
    }
  }

  /** Subscribe to every event. Returns an unsubscribe function. */
  subscribeAll(listener: DomainEventListener): () => void {
    this.anyListeners.add(listener);
    return () => {
      this.anyListeners.delete(listener);
    };
  }

  /** Subscribe to a specific event type. Returns an unsubscribe function. */
  subscribe(type: DomainEventType, listener: DomainEventListener): () => void {
    let set = this.typedListeners.get(type);
    if (!set) {
      set = new Set();
      this.typedListeners.set(type, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.typedListeners.delete(type);
      }
    };
  }

  /** Remove all listeners. For tests only. */
  clear(): void {
    this.anyListeners.clear();
    this.typedListeners.clear();
  }

  /** Current listener counts. For tests/diagnostics. */
  getListenerCounts(): { any: number; typed: Record<string, number> } {
    const typed: Record<string, number> = {};
    for (const [type, set] of this.typedListeners) {
      typed[type] = set.size;
    }
    return { any: this.anyListeners.size, typed };
  }
}
