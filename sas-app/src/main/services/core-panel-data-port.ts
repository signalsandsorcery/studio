/**
 * S-497 (L5 S5): the seam between the panel host's data METHODS on a core project (S5, `core-host-methods.ts`) and
 * the panel-data STORAGE on core projects (S6: key naming, value vs ref, the undo class, durability; doc 12 §8/§8.1).
 *
 * S5 owns the host side: which methods route here, the plugin's identity, that the scene a call names is a scene
 * of the open document, the close barrier (`isCoreProjectClosing()`: no data write joins a close), the read-only
 * refusal, and that a data write is never a batch member (each `set`/`delete` is its own call, outside any batch and
 * any `baseSeq`). S6 registers the storage with {@link registerCorePanelDataPort}; until it does, the routed data
 * reads answer "nothing stored" (null / {}) and the writes refuse with a clear "not available yet" (deferred to S6),
 * never reaching the music DB.
 *
 * A leaf module (types and one holder), so S6's implementation can import it without the host's graph.
 */

/** What a panel's data call addresses: one scene of the open core document, or the project. */
export type CorePanelDataScope = { kind: 'scene'; sceneId: string } | { kind: 'project' };

/** Who is writing: the plugin, and the C-9 actor / D26 group S5 resolved for the call. */
export interface CorePanelDataCaller {
  pluginId: string;
  actor: string;
  group?: string;
  /** The core project (`core:<path>`) the call started on: S6 refuses a write when another one is open by then. */
  projectRef: string;
}

/**
 * The storage S6 provides. Writes are `entity.putData` (or `entity.setData`), one per call, never batched; a write is
 * settled when its promise resolves (S6 decides whether that is acceptance or the commit, §8.1). Reads answer the
 * value as the panel stored it, or null.
 */
export interface CorePanelDataPort {
  /** Capture a source-specific check before asynchronous copy preparation. */
  captureSceneCopy?(sceneId: string, tracks: readonly string[]): () => boolean;
  get(caller: CorePanelDataCaller, scope: CorePanelDataScope, key: string): Promise<unknown>;
  getAll(caller: CorePanelDataCaller, scope: CorePanelDataScope): Promise<Record<string, unknown>>;
  set(caller: CorePanelDataCaller, scope: CorePanelDataScope, key: string, value: unknown): Promise<void>;
  /**
   * S-871 P3a: a write the caller must know landed (the host's own bookkeeping, e.g. the imported-sample index that
   * keeps the imported blobs past the core's 24 h import lease): sent now, resolved once the core accepted it, rejected
   * otherwise. Optional: a storage without it cannot keep an import (core-project-samples.ts refuses).
   */
  setAccepted?(caller: CorePanelDataCaller, scope: CorePanelDataScope, key: string, value: unknown): Promise<void>;
  delete(caller: CorePanelDataCaller, scope: CorePanelDataScope, key: string): Promise<void>;
}

let port: CorePanelDataPort | null = null;

/** S6: install the core panel-data storage (null removes it; tests use it too). */
export function registerCorePanelDataPort(next: CorePanelDataPort | null): void {
  port = next;
}

/** The installed storage, or null while S6's is not registered. */
export function corePanelDataPort(): CorePanelDataPort | null {
  return port;
}
