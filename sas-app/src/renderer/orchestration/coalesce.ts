/**
 * Same-frame event coalescing.
 *
 * Composite tools (`compose_scene`, `play_scene`)
 * fire bursts of events in <100ms. Without coalescing, the orchestrator
 * would spam toasts and re-trigger navigation on every child event.
 *
 * Coalescing groups events that arrive inside a short flush window
 * (default 50ms) and dispatches them as a batch. Built-in handlers can
 * inspect the whole batch via the workflow handler, while still receiving
 * each individual event through the per-type registry.
 */

import type { DomainEvent } from '../../shared/types/domain-events';

export type FlushHandler = (batch: DomainEvent[]) => void;

export interface CoalescerOptions {
  /** Flush window in ms. Default 50ms. */
  windowMs?: number;
  /** Max batch size before forced flush. Default 64. */
  maxBatch?: number;
  /** Override timer scheduler — used by tests. */
  setTimer?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  /** Override timer cancel — used by tests. */
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}

export class EventCoalescer {
  private buffer: DomainEvent[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly windowMs: number;
  private readonly maxBatch: number;
  private readonly setTimer: NonNullable<CoalescerOptions['setTimer']>;
  private readonly clearTimer: NonNullable<CoalescerOptions['clearTimer']>;
  private readonly onFlush: FlushHandler;

  constructor(onFlush: FlushHandler, opts: CoalescerOptions = {}) {
    this.onFlush = onFlush;
    this.windowMs = opts.windowMs ?? 50;
    this.maxBatch = opts.maxBatch ?? 64;
    this.setTimer = opts.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
    this.clearTimer = opts.clearTimer ?? ((id) => clearTimeout(id));
  }

  /** Push an event into the coalescer. May trigger an immediate flush if maxBatch is hit. */
  push(event: DomainEvent): void {
    this.buffer.push(event);
    if (this.buffer.length >= this.maxBatch) {
      this.flushNow();
      return;
    }
    if (this.timer == null) {
      this.timer = this.setTimer(() => {
        this.timer = null;
        this.flushNow();
      }, this.windowMs);
    }
  }

  /** Force a flush of any pending events synchronously. */
  flushNow(): void {
    if (this.timer != null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    if (this.buffer.length === 0) return;
    const batch = this.buffer;
    this.buffer = [];
    try {
      this.onFlush(batch);
    } catch (err) {
      // Swallow flush errors — one bad handler can't break the whole pipeline.
      console.error('[EventCoalescer] flush handler threw:', err);
    }
  }

  /** Drop pending events without dispatching. Used on unmount. */
  clear(): void {
    if (this.timer != null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    this.buffer = [];
  }

  /** Pending event count. For tests + diagnostics. */
  get pendingCount(): number {
    return this.buffer.length;
  }
}
