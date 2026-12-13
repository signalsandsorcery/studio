/**
 * The active transport context (S-419, D-223): which workstation row Space plays/stops. PRESENCE, never persisted,
 * never logged; `ui_view_state` reports it.
 *
 * The row the user last interacted with (pointerdown, or focus moving into it) is the context: `'arrangement'` for
 * the local ArrangementPane row, `'scene'` for the LoopWorkstation row (scenes column + plugin panels). DOM focus
 * alone is not enough — after a click focus usually sits on <body>. The rows mark themselves with
 * `data-transport-context` (DeckRows); the Cloud tab's iframe is not a context (its keys never reach this window).
 * Default on load: `'scene'`.
 */
import { useSyncExternalStore } from 'react';
import type { UiTransportContext } from '../../shared/ui-commands/protocol';

export type TransportContext = UiTransportContext;
export const TRANSPORT_CONTEXTS: readonly TransportContext[] = ['arrangement', 'scene'];
export const DEFAULT_TRANSPORT_CONTEXT: TransportContext = 'scene';
/** The attribute a workstation row carries to name its context. */
export const TRANSPORT_CONTEXT_ATTR = 'data-transport-context';

export class TransportContextStore {
  private value: TransportContext = DEFAULT_TRANSPORT_CONTEXT;
  private readonly listeners = new Set<() => void>();

  get(): TransportContext {
    return this.value;
  }

  set(next: TransportContext): void {
    if (next === this.value) return;
    this.value = next;
    for (const l of [...this.listeners]) l();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }
}

let shared: TransportContextStore | null = null;
/** The renderer's one transport-context store. */
export function transportContext(): TransportContextStore {
  if (!shared) shared = new TransportContextStore();
  return shared;
}

/** Tests: a fresh store (back to the default context). */
export function resetTransportContextForTests(): TransportContextStore {
  shared = new TransportContextStore();
  return shared;
}

export function isTransportContext(value: unknown): value is TransportContext {
  return value === 'arrangement' || value === 'scene';
}

/** The context of the row an element sits in, or null outside both rows. */
export function contextOfElement(el: EventTarget | null): TransportContext | null {
  const node = el as Element | null;
  if (!node || typeof node.closest !== 'function') return null;
  const row = node.closest(`[${TRANSPORT_CONTEXT_ATTR}]`);
  const value = row?.getAttribute(TRANSPORT_CONTEXT_ATTR);
  return isTransportContext(value) ? value : null;
}

/**
 * Follow the user's last interaction: a pointerdown or a focus move inside a row makes that row the context. Capture
 * phase, so a handler that stops propagation inside a row (the arranger canvas) still counts. Returns the uninstall.
 */
export function installTransportContextTracking(target: Window = window, store: TransportContextStore = transportContext()): () => void {
  const follow = (e: Event): void => {
    const ctx = contextOfElement(e.target);
    if (ctx) store.set(ctx);
  };
  target.addEventListener('pointerdown', follow, true);
  target.addEventListener('focusin', follow, true);
  return (): void => {
    target.removeEventListener('pointerdown', follow, true);
    target.removeEventListener('focusin', follow, true);
  };
}

/** The current context, re-rendering on change (the row indicator). */
export function useTransportContext(store: TransportContextStore = transportContext()): TransportContext {
  return useSyncExternalStore(
    (l: () => void) => store.subscribe(l),
    () => store.get(),
    () => store.get()
  );
}
