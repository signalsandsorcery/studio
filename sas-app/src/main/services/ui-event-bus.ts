/**
 * UiEventBus (S-390): `uiEvent`s — what a `ui.*` command did to the VIEW (a panel opened, a track revealed, a prompt
 * typed) when it changed no project document state through a registry tool. Distinct from the domain events
 * (those are document changes); the HTTP door relays them on the SSE channel `uiEvent`, recorded in S-387's
 * EventStream replay ring like every other frame. They are presence: never written to the intent log
 * (design D invariant 6).
 */
import type { Actor } from '../../shared/types/actor';
import type { UiPerformance } from '../../shared/ui-commands/catalogue';
import { EventStream } from './event-stream';

export interface UiEvent {
  type: 'ui:command-performed';
  commandId: string;
  args: Record<string, unknown>;
  performance: UiPerformance;
  /** False when the wanted view already held. */
  changed: boolean;
  steps: string[];
  actor: Actor;
  /** The registry intent of the `ui_*` tool call that performed it. */
  intentId?: string;
  /** Position in the one event stream (stamped on emit). */
  seq?: number;
  timestamp: number;
}

export type UiEventListener = (event: UiEvent) => void;

export class UiEventBus {
  private static instance: UiEventBus | null = null;
  private readonly listeners = new Set<UiEventListener>();

  static getInstance(): UiEventBus {
    if (!UiEventBus.instance) UiEventBus.instance = new UiEventBus();
    return UiEventBus.instance;
  }

  /** Tests. */
  static resetForTests(): UiEventBus {
    UiEventBus.instance = new UiEventBus();
    return UiEventBus.instance;
  }

  /** Emit (stamping the stream seq); a listener's failure never reaches the others. */
  emit(raw: UiEvent): UiEvent {
    const event: UiEvent = raw.seq !== undefined ? raw : { ...raw, seq: EventStream.getInstance().nextSeq() };
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (err: unknown) {
        console.error('[UiEventBus] listener threw:', err);
      }
    }
    return event;
  }

  subscribe(listener: UiEventListener): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  listenerCount(): number {
    return this.listeners.size;
  }
}
