/**
 * S-485 (L5 S3, doc 12 §2.3): the renderer's reload on `core:document-changed` (a core project's document changed:
 * an intent from this UI, an agent, MCP, the CLI, or a session change). LoopWorkstation hands it the same debounced
 * full reload it runs on `mutations:tool-executed`, so the project view re-reads get-current-project.
 */

/** The preload's domain-event bridge (preload/index.ts `events`), not part of the declared ElectronAPI type. */
export interface DomainEventsBridge {
  onDomainEvent?: (type: string, cb: () => void) => () => void;
}

export const CORE_DOCUMENT_CHANGED = 'core:document-changed';

/** Subscribe `reload` to the event; returns the unsubscribe (a no-op when the bridge is absent). */
export function subscribeCoreDocumentReload(events: DomainEventsBridge | undefined, reload: (reason: string) => void): () => void {
  const off = events?.onDomainEvent?.(CORE_DOCUMENT_CHANGED, () => reload(CORE_DOCUMENT_CHANGED));
  return off ?? ((): void => undefined);
}

/** The bridge from `window` (renderer only). */
export function windowDomainEvents(): DomainEventsBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { electronAPI?: { events?: DomainEventsBridge } }).electronAPI?.events;
}
