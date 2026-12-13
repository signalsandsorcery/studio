/**
 * Host project context — which project the DESKTOP APP currently has bound.
 *
 * When the SPA runs embedded (see embed.ts), the host posts
 * 'sas-arranger:project-context' {documentId, title} so the embed can follow
 * the app's bound project instead of parking on the all-projects list. This
 * store is the pure half: it validates raw postMessage payloads and exposes
 * a useSyncExternalStore-shaped snapshot. Wiring to window lives in embed.ts
 * so this module stays testable without a DOM.
 *
 * Snapshot identity contract: a repost of an IDENTICAL context keeps the
 * same snapshot reference and does not notify — useSyncExternalStore and the
 * follower effect rely on that to stay quiet on the host's periodic reposts.
 */

export interface HostProjectContext {
  /** The desktop project's stable identity — ProjectSummary.document_id. */
  documentId: string;
  title: string | null;
}

export interface HostProjectStore {
  /** Feed a raw postMessage payload; anything that is not a valid
   *  'sas-arranger:project-context' message is ignored. */
  accept(data: unknown): void;
  subscribe(listener: () => void): () => void;
  getSnapshot(): HostProjectContext | null;
}

export function createHostProjectStore(): HostProjectStore {
  let snapshot: HostProjectContext | null = null;
  const listeners = new Set<() => void>();

  return {
    accept(data: unknown): void {
      if (typeof data !== 'object' || data === null) return;
      const message = data as { type?: unknown; documentId?: unknown; title?: unknown };
      if (message.type !== 'sas-arranger:project-context') return;
      if (typeof message.documentId !== 'string' || message.documentId.length === 0) return;
      const next: HostProjectContext = {
        documentId: message.documentId,
        title: typeof message.title === 'string' ? message.title : null,
      };
      if (
        snapshot &&
        snapshot.documentId === next.documentId &&
        snapshot.title === next.title
      ) {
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
    getSnapshot(): HostProjectContext | null {
      return snapshot;
    },
  };
}
