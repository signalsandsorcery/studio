/**
 * Versioned, single-transaction project document store for Web Lab.
 *
 * Keeps project state, plugin track snapshots, index metadata, and asset blobs
 * in one IndexedDB database (`sas-studio-documents-v1`) so every commit and
 * `Save As` copy either lands completely or rolls back with zero partial state.
 *
 * Not in use yet: Studio on the Web still keeps its projects in localStorage (browserProjectPersistence.ts).
 */
import type { BrowserProjectState } from './browserProjectPersistence';
import { projectStateKey } from './browserProjectPersistence';
import { browserStorageKey } from './browserClerkLoader';
import { STORAGE_FULL, storageErrorWords } from './browserStoredRecords';

export const DOCUMENT_DB_NAME = 'sas-studio-documents-v1';
export const DOCUMENT_DB_VERSION = 1;
export const DOCUMENT_SCHEMA_VERSION = 1;

export const STORE_DOCUMENTS = 'documents';
export const STORE_INDEX = 'index';
export const STORE_ASSETS = 'assets';

export interface DocumentOpReceipt {
  opId: string;
  revision: number;
  appliedAt: string;
}

export interface StudioDocumentRecord {
  schemaVersion: typeof DOCUMENT_SCHEMA_VERSION;
  targetProfile: 'web';
  projectId: string;
  name: string;
  revision: number;
  openingId: string;
  updatedAt: string;
  lastOpReceipt: DocumentOpReceipt | null;
  state: BrowserProjectState;
  pluginSnapshot: Record<string, unknown> | null;
  assetRefs: string[];
}

export interface StudioDocumentIndexEntry {
  projectId: string;
  name: string;
  revision: number;
  updatedAt: string;
}

export interface StudioAssetRecord {
  assetId: string;
  bytes: Uint8Array;
  contentType?: string;
  updatedAt: string;
}

export type DocumentStoreErrorCode =
  | 'REVISION_CONFLICT'
  | 'STALE_OPENING'
  | 'NOT_FOUND'
  | 'ABORTED'
  | 'NEWER_FORMAT'
  | 'STORAGE_FULL'
  | 'STORAGE_UNAVAILABLE';

export type DocumentStoreResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: DocumentStoreErrorCode; error: string };

export interface CommitDocumentInput {
  projectId: string;
  name: string;
  expectedRevision: number;
  openingId: string;
  opId: string;
  state: BrowserProjectState;
  pluginSnapshot: Record<string, unknown> | null;
  assetRefs?: readonly string[];
  newAssets?: readonly StudioAssetRecord[];
  /** Optional fault-injection hook for verifying atomic rollback in tests. */
  afterWriteDocuments?: () => void;
}

export interface SaveAsDocumentInput {
  sourceProjectId: string;
  targetProjectId: string;
  targetName: string;
  targetOpeningId: string;
  opId: string;
  /** Optional fault-injection hook for verifying atomic rollback in tests. */
  afterWriteTarget?: () => void;
}

/**
 * Minimal transactional backend contract matching IndexedDB's single `readwrite`
 * transaction across `documents`, `index`, and `assets`.
 */
export interface DocumentTxContext {
  getDocument(projectId: string): Promise<StudioDocumentRecord | undefined>;
  getAllDocuments(): Promise<StudioDocumentRecord[]>;
  putDocument(record: StudioDocumentRecord): Promise<void>;
  deleteDocument(projectId: string): Promise<void>;
  getIndex(projectId: string): Promise<StudioDocumentIndexEntry | undefined>;
  getAllIndex(): Promise<StudioDocumentIndexEntry[]>;
  putIndex(entry: StudioDocumentIndexEntry): Promise<void>;
  deleteIndex(projectId: string): Promise<void>;
  getAsset(assetId: string): Promise<StudioAssetRecord | undefined>;
  getAllAssets(): Promise<StudioAssetRecord[]>;
  putAsset(asset: StudioAssetRecord): Promise<void>;
  deleteAsset(assetId: string): Promise<void>;
}

export interface DocumentStoreBackend {
  runTransaction<T>(fn: (tx: DocumentTxContext) => Promise<T>): Promise<T>;
}

class DocumentAbortError extends Error {
  constructor(
    public readonly code: DocumentStoreErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const NEWER = 'This project was saved by a newer Lab. Reload the page to open it.';

/** A page of an older Studio must not write over what a newer one stored: it would lose what it does not know. */
function refuseNewer(record: StudioDocumentRecord | undefined): void {
  if (record && record.schemaVersion > DOCUMENT_SCHEMA_VERSION) {
    throw new DocumentAbortError('NEWER_FORMAT', NEWER);
  }
}

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('The browser could not read or store the project.'));
  });
}

function openDocumentDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new DocumentAbortError('STORAGE_UNAVAILABLE', 'This browser does not let Lab store projects. A private window can be the reason.'));
  }
  return new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DOCUMENT_DB_NAME, DOCUMENT_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_DOCUMENTS)) {
        db.createObjectStore(STORE_DOCUMENTS, { keyPath: 'projectId' });
      }
      if (!db.objectStoreNames.contains(STORE_INDEX)) {
        db.createObjectStore(STORE_INDEX, { keyPath: 'projectId' });
      }
      if (!db.objectStoreNames.contains(STORE_ASSETS)) {
        db.createObjectStore(STORE_ASSETS, { keyPath: 'assetId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Could not open document database'));
    req.onblocked = () => reject(new Error('Document database is busy in another tab'));
  });
}

export function createIndexedDbBackend(): DocumentStoreBackend {
  return {
    async runTransaction<T>(fn: (tx: DocumentTxContext) => Promise<T>): Promise<T> {
      const db = await openDocumentDb();
      try {
        return await new Promise<T>((resolve, reject) => {
          const idbTx = db.transaction([STORE_DOCUMENTS, STORE_INDEX, STORE_ASSETS], 'readwrite');
          const docs = idbTx.objectStore(STORE_DOCUMENTS);
          const idx = idbTx.objectStore(STORE_INDEX);
          const assets = idbTx.objectStore(STORE_ASSETS);

          let out!: T;
          let failed: unknown = null;
          let hasFailed = false;

          idbTx.oncomplete = () => {
            if (hasFailed) reject(failed);
            else resolve(out);
          };
          idbTx.onabort = () => {
            reject(hasFailed ? failed : (idbTx.error ?? new Error('Document transaction aborted')));
          };
          idbTx.onerror = () => {
            if (!hasFailed) {
              hasFailed = true;
              failed = idbTx.error ?? new Error('Document transaction failed');
            }
          };

          const ctx: DocumentTxContext = {
            getDocument: (projectId) => idbReq(docs.get(projectId) as IDBRequest<StudioDocumentRecord | undefined>),
            getAllDocuments: () => idbReq(docs.getAll() as IDBRequest<StudioDocumentRecord[]>),
            putDocument: (record) => idbReq(docs.put(record)).then(() => undefined),
            deleteDocument: (projectId) => idbReq(docs.delete(projectId)).then(() => undefined),
            getIndex: (projectId) => idbReq(idx.get(projectId) as IDBRequest<StudioDocumentIndexEntry | undefined>),
            getAllIndex: () => idbReq(idx.getAll() as IDBRequest<StudioDocumentIndexEntry[]>),
            putIndex: (entry) => idbReq(idx.put(entry)).then(() => undefined),
            deleteIndex: (projectId) => idbReq(idx.delete(projectId)).then(() => undefined),
            getAsset: (assetId) => idbReq(assets.get(assetId) as IDBRequest<StudioAssetRecord | undefined>),
            getAllAssets: () => idbReq(assets.getAll() as IDBRequest<StudioAssetRecord[]>),
            putAsset: (asset) => idbReq(assets.put(asset)).then(() => undefined),
            deleteAsset: (assetId) => idbReq(assets.delete(assetId)).then(() => undefined),
          };

          Promise.resolve()
            .then(() => fn(ctx))
            .then((val) => {
              out = val;
            })
            .catch((err) => {
              hasFailed = true;
              failed = err;
              try {
                idbTx.abort();
              } catch {
                // Already aborted/finished
              }
            });
        });
      } finally {
        db.close();
      }
    },
  };
}

function cloneValue<T>(value: T): T {
  if (typeof globalThis.structuredClone === 'function') {
    return globalThis.structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

export interface MirrorStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const PROJECTS_KEY = browserStorageKey('sas-browser-projects');
const TRACKS_KEY = browserStorageKey('sas-web-plugin-state-v1');

export class BrowserDocumentStore {
  constructor(
    private readonly backend: DocumentStoreBackend = createIndexedDbBackend(),
    private readonly mirror?: MirrorStorage,
  ) {}

  private syncMirror(record: StudioDocumentRecord): void {
    if (!this.mirror) return;
    try {
      this.mirror.setItem(projectStateKey(record.projectId), JSON.stringify(record.state));
      if (record.pluginSnapshot !== null) {
        this.mirror.setItem(
          `${TRACKS_KEY}::${record.projectId}`,
          JSON.stringify(record.pluginSnapshot),
        );
      }
      const rawList = this.mirror.getItem(PROJECTS_KEY);
      const list = rawList ? (JSON.parse(rawList) as Array<{ id: string; name: string; updatedAt?: string }>) : [];
      if (Array.isArray(list)) {
        const next = list.filter((row) => row && row.id !== record.projectId);
        next.push({ id: record.projectId, name: record.name, updatedAt: record.updatedAt });
        this.mirror.setItem(PROJECTS_KEY, JSON.stringify(next));
      }
    } catch {
      // Mirror is best-effort read-through; IndexedDB remains authoritative.
    }
  }

  async get(projectId: string): Promise<StudioDocumentRecord | null> {
    const found = await this.backend.runTransaction((tx) => tx.getDocument(projectId));
    return found ?? null;
  }

  async listIndex(): Promise<StudioDocumentIndexEntry[]> {
    return this.backend.runTransaction((tx) => tx.getAllIndex());
  }

  async getAsset(assetId: string): Promise<StudioAssetRecord | null> {
    const found = await this.backend.runTransaction((tx) => tx.getAsset(assetId));
    return found ?? null;
  }

  async open(projectId: string, openingId: string): Promise<DocumentStoreResult<StudioDocumentRecord>> {
    try {
      const updated = await this.backend.runTransaction(async (tx) => {
        const existing = await tx.getDocument(projectId);
        if (!existing) {
          throw new DocumentAbortError('NOT_FOUND', `Project not found: ${projectId}`);
        }
        refuseNewer(existing);
        const next: StudioDocumentRecord = {
          ...existing,
          openingId,
        };
        await tx.putDocument(next);
        return next;
      });
      return { ok: true, data: updated };
    } catch (err) {
      return toStoreError(err);
    }
  }

  /**
   * Migrates a legacy `localStorage`-only project into `sas-studio-documents-v1` if absent.
   */
  async migrateLegacyProject(
    projectId: string,
    name: string,
    openingId: string,
    storage: MirrorStorage,
  ): Promise<DocumentStoreResult<StudioDocumentRecord>> {
    try {
      const rawState = storage.getItem(projectStateKey(projectId));
      if (!rawState) {
        return { ok: false, code: 'NOT_FOUND', error: `No legacy state for project ${projectId}` };
      }
      const state = JSON.parse(rawState) as BrowserProjectState;
      if ((state.formatVersion ?? 1) > DOCUMENT_SCHEMA_VERSION) throw new DocumentAbortError('NEWER_FORMAT', NEWER);
      const rawTracks = storage.getItem(`${TRACKS_KEY}::${projectId}`);
      const pluginSnapshot = rawTracks ? (JSON.parse(rawTracks) as Record<string, unknown>) : null;
      const record = await this.backend.runTransaction(async (tx) => {
        const existing = await tx.getDocument(projectId);
        if (existing) return existing;
        const now = new Date().toISOString();
        const migrated: StudioDocumentRecord = {
          schemaVersion: DOCUMENT_SCHEMA_VERSION,
          targetProfile: 'web',
          projectId,
          name,
          revision: 1,
          openingId,
          updatedAt: now,
          lastOpReceipt: { opId: `migrate:${projectId}`, revision: 1, appliedAt: now },
          state: { ...state, projectId, formatVersion: DOCUMENT_SCHEMA_VERSION },
          pluginSnapshot,
          assetRefs: [],
        };
        await tx.putDocument(migrated);
        await tx.putIndex({ projectId, name, revision: 1, updatedAt: now });
        return migrated;
      });
      return { ok: true, data: record };
    } catch (err) {
      return toStoreError(err);
    }
  }

  async commit(input: CommitDocumentInput): Promise<DocumentStoreResult<DocumentOpReceipt>> {
    try {
      const { record, receipt, replayed } = await this.backend.runTransaction(async (tx) => {
        const existing = await tx.getDocument(input.projectId);
        refuseNewer(existing);
        if (existing) {
          // Idempotent replay: matching opId returns the original receipt without bumping revision.
          if (existing.lastOpReceipt && existing.lastOpReceipt.opId === input.opId) {
            return { record: existing, receipt: existing.lastOpReceipt, replayed: true };
          }
          if (existing.openingId !== input.openingId) {
            throw new DocumentAbortError(
              'STALE_OPENING',
              'This project was reopened in the meantime. Reload before saving.',
            );
          }
          if (existing.revision !== input.expectedRevision) {
            throw new DocumentAbortError(
              'REVISION_CONFLICT',
              `Revision conflict: expected ${input.expectedRevision}, found ${existing.revision}.`,
            );
          }
        } else if (input.expectedRevision !== 0) {
          throw new DocumentAbortError(
            'REVISION_CONFLICT',
            `Revision conflict: project does not exist (expected ${input.expectedRevision}).`,
          );
        }

        const now = new Date().toISOString();
        const nextRevision = (existing?.revision ?? 0) + 1;
        const opReceipt: DocumentOpReceipt = {
          opId: input.opId,
          revision: nextRevision,
          appliedAt: now,
        };
        const assetRefs = [...new Set(input.assetRefs ?? existing?.assetRefs ?? [])];
        const nextDoc: StudioDocumentRecord = {
          schemaVersion: DOCUMENT_SCHEMA_VERSION,
          targetProfile: 'web',
          projectId: input.projectId,
          name: input.name,
          revision: nextRevision,
          openingId: input.openingId,
          updatedAt: now,
          lastOpReceipt: opReceipt,
          state: cloneValue({ ...input.state, projectId: input.projectId, formatVersion: DOCUMENT_SCHEMA_VERSION }),
          pluginSnapshot: input.pluginSnapshot ? cloneValue(input.pluginSnapshot) : null,
          assetRefs,
        };

        await tx.putDocument(nextDoc);
        if (input.afterWriteDocuments) {
          input.afterWriteDocuments();
        }
        await tx.putIndex({
          projectId: input.projectId,
          name: input.name,
          revision: nextRevision,
          updatedAt: now,
        });
        for (const asset of input.newAssets ?? []) {
          await tx.putAsset({
            ...asset,
            bytes: asset.bytes.slice(),
            updatedAt: now,
          });
        }
        return { record: nextDoc, receipt: opReceipt, replayed: false };
      });

      if (!replayed) {
        this.syncMirror(record);
      }
      return { ok: true, data: receipt };
    } catch (err) {
      return toStoreError(err);
    }
  }

  /**
   * Atomically copies a project document + index entry to a new ID inside a single transaction.
   */
  async saveAsAtomic(input: SaveAsDocumentInput): Promise<DocumentStoreResult<StudioDocumentRecord>> {
    try {
      const target = await this.backend.runTransaction(async (tx) => {
        const source = await tx.getDocument(input.sourceProjectId);
        if (!source) {
          throw new DocumentAbortError('NOT_FOUND', `Source project not found: ${input.sourceProjectId}`);
        }
        refuseNewer(source);
        const existingTarget = await tx.getDocument(input.targetProjectId);
        if (existingTarget) {
          if (existingTarget.lastOpReceipt?.opId === input.opId) {
            return existingTarget;
          }
          throw new DocumentAbortError('REVISION_CONFLICT', `Target project already exists: ${input.targetProjectId}`);
        }
        const now = new Date().toISOString();
        const copied: StudioDocumentRecord = {
          schemaVersion: DOCUMENT_SCHEMA_VERSION,
          targetProfile: 'web',
          projectId: input.targetProjectId,
          name: input.targetName,
          revision: 1,
          openingId: input.targetOpeningId,
          updatedAt: now,
          lastOpReceipt: { opId: input.opId, revision: 1, appliedAt: now },
          state: cloneValue({ ...source.state, projectId: input.targetProjectId }),
          pluginSnapshot: source.pluginSnapshot ? cloneValue(source.pluginSnapshot) : null,
          assetRefs: [...source.assetRefs],
        };
        await tx.putDocument(copied);
        if (input.afterWriteTarget) {
          input.afterWriteTarget();
        }
        await tx.putIndex({
          projectId: input.targetProjectId,
          name: input.targetName,
          revision: 1,
          updatedAt: now,
        });
        return copied;
      });
      this.syncMirror(target);
      return { ok: true, data: target };
    } catch (err) {
      return toStoreError(err);
    }
  }

  /**
   * Removes unreferenced asset blobs in a single transaction.
   */
  async collectUnreferencedAssets(): Promise<DocumentStoreResult<string[]>> {
    try {
      const removed = await this.backend.runTransaction(async (tx) => {
        const allDocs = await tx.getAllDocuments();
        const referenced = new Set<string>();
        for (const doc of allDocs) {
          for (const ref of doc.assetRefs) referenced.add(ref);
        }
        const allAssets = await tx.getAllAssets();
        const dropped: string[] = [];
        for (const asset of allAssets) {
          if (!referenced.has(asset.assetId)) {
            await tx.deleteAsset(asset.assetId);
            dropped.push(asset.assetId);
          }
        }
        return dropped;
      });
      return { ok: true, data: removed };
    } catch (err) {
      return toStoreError(err);
    }
  }
}

function toStoreError<T>(err: unknown): DocumentStoreResult<T> {
  if (err instanceof DocumentAbortError) {
    return { ok: false, code: err.code, error: err.message };
  }
  const name = (err as { name?: unknown } | null)?.name;
  const error = storageErrorWords(err);
  if (error === STORAGE_FULL) return { ok: false, code: 'STORAGE_FULL', error };
  if (name === 'SecurityError' || name === 'InvalidStateError') return { ok: false, code: 'STORAGE_UNAVAILABLE', error };
  // The whole database is of a newer Studio.
  if (name === 'VersionError') return { ok: false, code: 'NEWER_FORMAT', error: NEWER };
  return { ok: false, code: 'ABORTED', error };
}
