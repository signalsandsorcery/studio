import { watchCoreSceneContracts, reconcileCoreSceneContracts, clearCoreSceneContracts, coreSceneContractSnapshot } from './core-scene-contract-service';
/**
 * S-485 (L5 slice S3, doc 12 §2.3): the app's one `CoreDocumentStore`, and the read-side entry points the legacy
 * chokepoints call.
 *
 * The store is created on the first core open (core-project-session.ts `adopt`), never at boot, so until a core
 * project opens every reader returns null.
 *
 * `activeCoreDocument()` answers only while a core project is open AND the store holds that project's document, so
 * a reader can never see a document of a project that was closed.
 */

import type { CoreProjectClient, CoreSnapshotHead } from './core-project-client';
import { CoreDocumentStore, type CoreDocumentChange } from './core-document-store';
import type { CoreDocument } from './core-document';
import type { Actor } from '../../shared/types/actor';
import { getCurrentCoreProject, isCoreProjectOpen, type CoreProjectState } from './core-project-state';
import { coreSceneBars, coreSceneTimeSignature, currentProjectDto, type CoreProjectDtoResponse } from './core-dto-adapter';

let store: CoreDocumentStore | null = null;
let storeClient: CoreProjectClient | null = null;
let emitOverride: ((change: CoreDocumentChange) => void) | null = null;

/** The store, or null when no core project was ever opened. */
export function peekCoreDocumentStore(): CoreDocumentStore | null {
  return store;
}

/** The open core project and its document, or null (no core project, or its document is not held). */
export function activeCoreDocument(): { state: CoreProjectState; doc: CoreDocument; store: CoreDocumentStore } | null {
  const state = getCurrentCoreProject();
  if (!state || !store) return null;
  const doc = store.getDocument();
  if (!doc || store.getProjectId() !== state.id) return null;
  return { state, doc, store };
}

const NOT_LOADED = 'The project document is not loaded yet.';

// ---------------------------------------------------------------------------------------------------------------
// The read routes the legacy chokepoints branch to. Each answers null when no core project is open (the caller then
// runs its legacy code unchanged); while one is open it never falls through to the DB, whose rows belong to legacy
// projects only.
// ---------------------------------------------------------------------------------------------------------------

/** `project-binding:get-current-project` on a core project. */
export function coreCurrentProjectResponse(): CoreProjectDtoResponse | { success: false; message: string } | null {
  if (!isCoreProjectOpen()) return null;
  const a = activeCoreDocument();
  return a ? currentProjectDto(a.doc, a.state, coreSceneContractSnapshot) : { success: false, message: NOT_LOADED };
}

/** `scene:getBars` on a core project. */
export function coreSceneBarsResponse(sceneId: string): { success: boolean; bars?: number; error?: string } | null {
  if (!isCoreProjectOpen()) return null;
  const a = activeCoreDocument();
  return a ? coreSceneBars(a.doc, sceneId) : { success: false, error: NOT_LOADED };
}

/** `scene:getTimeSignature` on a core project. */
export function coreSceneTimeSignatureResponse(sceneId: string): { success: boolean; timeSignature?: string; error?: string } | null {
  if (!isCoreProjectOpen()) return null;
  const a = activeCoreDocument();
  return a ? coreSceneTimeSignature(a.doc, sceneId) : { success: false, error: NOT_LOADED };
}

/**
 * The actor of a core intent (core actor.rs: `app`, `user`, `cli`, `mcp`, `agent:<id>`, `plugin:<id>`; `core:*` is the
 * core's own) → the app's legacy provenance (domain-events.ts `Provenance`). Panel writes are the user's, as on legacy.
 */
export function provenanceForCoreActor(actor: string | null): 'user' | 'agent' | 'cli' | 'system' {
  if (!actor) return 'system';
  if (actor === 'app' || actor === 'user' || actor.startsWith('plugin:')) return 'user';
  if (actor === 'cli') return 'cli';
  if (actor === 'mcp' || actor.startsWith('agent:')) return 'agent';
  return 'system';
}

/**
 * The domain event's structured actor for a core actor (red team N3), so the run recorder attributes an agent's core
 * changes to its run (`actor.runId`). Null: let the bus derive one from the provenance.
 */
export function eventActorForCoreActor(actor: string | null): Actor | null {
  if (!actor) return null;
  if (actor.startsWith('agent:')) {
    return { participantId: actor, kind: 'agent', surface: 'internal', runId: actor.slice('agent:'.length), verified: true };
  }
  if (actor === 'mcp') return { participantId: 'core:mcp', kind: 'agent', surface: 'mcp', verified: true };
  if (actor === 'cli') return { participantId: 'core:cli', kind: 'human', surface: 'cli', verified: true };
  if (actor.startsWith('plugin:')) return { participantId: actor, kind: 'human', surface: 'plugin', verified: true };
  return null;
}

/** The default relay: the `core:document-changed` domain event (→ renderer `domain:event`, HTTP SSE). */
function relay(change: CoreDocumentChange): void {
  if (change.reason !== 'availability') reconcileCoreSceneContracts();
  if (emitOverride) {
    emitOverride(change);
    return;
  }
  // S-578: the ❄ follows the document (an undo, a redo, another client's write): a track whose freeze record came or
  // went gets the freeze push, so every badge and drawer re-reads its state.
  void import('./core-track-freeze')
    .then((m) => m.noteCoreFreezeChanges())
    .catch((err: unknown) => {
      console.warn(`[CoreDocument] freeze watch failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  void Promise.all([import('./domain-event-bus'), import('../../shared/types/domain-events')])
    .then(([{ DomainEventBus }, { makeDomainEvent }]) => {
      const actor = eventActorForCoreActor(change.actor);
      DomainEventBus.getInstance().emit(
        makeDomainEvent('core:document-changed', { ...change }, {
          provenance: provenanceForCoreActor(change.actor),
          ...(actor ? { actor } : {}),
        })
      );
    })
    .catch((err: unknown) => {
      console.warn(`[CoreDocument] core:document-changed relay failed: ${err instanceof Error ? err.message : String(err)}`);
    });
}

let unsubscribeLink: (() => void) | null = null;
/** S-614: who hears each snapshot head the store reads (the session restores `refused` after a reconnect). */
let snapshotHeadListeners: Array<(head: CoreSnapshotHead) => void> = [];

function observeSnapshotHeads(listener: (head: CoreSnapshotHead) => void): () => void {
  snapshotHeadListeners.push(listener);
  return (): void => {
    snapshotHeadListeners = snapshotHeadListeners.filter((l) => l !== listener);
  };
}

function tellSnapshotHead(head: CoreSnapshotHead): void {
  for (const l of [...snapshotHeadListeners]) {
    try {
      l(head);
    } catch (err) {
      console.warn(`[CoreDocument] a snapshot listener failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * The store over the client (created once per client). When the client can say that its link came back (a socket
 * heal, a reconnect, an engine restart), the store resyncs then (red team S1b; the outbox contract: "it resyncs on
 * reconnect").
 */
export function coreDocumentStoreFor(client: CoreProjectClient): CoreDocumentStore {
  if (store && storeClient === client) return store;
  clearCoreSceneContracts();
  store?.clear();
  unsubscribeLink?.();
  unsubscribeLink = null;
  storeClient = client;
  const created = new CoreDocumentStore({
    fetchSnapshot: async () => {
      if (!client.snapshot) return { ok: false, errorCode: 'METHOD_NOT_FOUND', error: 'the core client cannot read the snapshot' };
      const r = await client.snapshot();
      return r.ok ? { ok: true, data: r.data.raw, notifyHead: () => tellSnapshotHead(r.data.head) } : r;
    },
    fetchClips: async (clipIds: string[]) => {
      if (!client.clips) return { ok: false, errorCode: 'METHOD_NOT_FOUND', error: 'the core client cannot read clips' };
      return client.clips(clipIds);
    },
    emit: relay,
    now: () => Date.now(),
    warn: (m: string) => console.warn(m),
  });
  store = created;
  watchCoreSceneContracts((sceneId) => {
    const a = activeCoreDocument();
    if (a) relay({ projectId: a.state.id, seq: a.doc.seq, fromSeq: a.doc.seq, scope: [`scene:${sceneId}:contractPrompt`], actor: null, actors: [], reason: 'availability' });
  });
  if (client.onLinkRestored) {
    unsubscribeLink = client.onLinkRestored(() => {
      if (created.getDocument()) {
        console.warn('[CoreDocument] the engine link came back: resyncing the document');
        void created.resync();
      }
    });
  }
  return created;
}

/**
 * Read-your-writes (red team S2): resolves with the document once it holds `seq` (a tool that submitted an intent
 * and was answered seq N awaits this before it resolves selectors or inspects). Rejects with no core project, on
 * close, or after `timeoutMs`.
 */
export function whenCoreDocumentAt(seq: number, timeoutMs?: number): Promise<CoreDocument> {
  if (!isCoreProjectOpen() || !store) return Promise.reject(new Error('No core project is open.'));
  return store.whenAtLeast(seq, timeoutMs);
}

/** The lifecycle hooks the core project session drives (core-project-session.ts `CoreDocumentHooks`). */
export function coreDocumentHooksFor(client: CoreProjectClient): {
  opening(): void;
  adopt(raw: unknown, projectId: string): { ok: true } | { ok: false; error: string };
  clear(): void;
  onEvent(eventName: string, params: Record<string, unknown>): void;
  movedTo(projectId: string, raw?: unknown): void;
  savingAs(): void;
  saveAsRefused(): void;
  observeSnapshotHeads(listener: (head: CoreSnapshotHead) => void): () => void;
} {
  return {
    opening: (): void => { clearCoreSceneContracts(); coreDocumentStoreFor(client).beginOpen(); },
    adopt: (raw: unknown, projectId: string): { ok: true } | { ok: false; error: string } => {
      const r = coreDocumentStoreFor(client).reset(raw, projectId);
      return r.ok ? { ok: true } : { ok: false, error: r.error };
    },
    clear: (): void => { clearCoreSceneContracts(); store?.clear(); },
    onEvent: (eventName: string, params: Record<string, unknown>): void => {
      store?.handleEvent(eventName, params);
      if (eventName !== 'intentApplied' || typeof params.seq !== 'number' || params.undoes !== undefined || params.redoes !== undefined) return;
      const { nameCoreEvent } = require('./core-step-labels') as typeof import('./core-step-labels');
      nameCoreEvent(params.seq, params.command, Array.isArray(params.scope) ? params.scope.filter((key): key is string => typeof key === 'string') : []);
    },
    movedTo: (projectId: string, raw?: unknown): void => store?.movedTo(projectId, raw),
    savingAs: (): void => store?.savingAs(),
    saveAsRefused: (): void => store?.saveAsRefused(),
    observeSnapshotHeads,
  };
}

/** Test seam: forget the store and route changes to `emit` (null: the domain event bus). */
export function _resetCoreDocumentRuntimeForTests(emit: ((change: CoreDocumentChange) => void) | null = null): void {
  clearCoreSceneContracts();
  store?.clear();
  unsubscribeLink?.();
  unsubscribeLink = null;
  store = null;
  storeClient = null;
  snapshotHeadListeners = [];
  emitOverride = emit;
}
