/**
 * Transactional persistence tests for BrowserDocumentStore:
 * - Two-scene interrupted save leaves prior revision + both scenes + plugin tracks intact.
 * - Mid-Save As abort leaves zero orphan index entries or partial target document.
 * - Rapid A -> B -> A reopen fences late writes with STALE_OPENING.
 * - Duplicate opId replays original receipt without incrementing revision.
 * - Concurrent expectedRevision mismatch returns REVISION_CONFLICT.
 * - Safe asset GC removes only unreferenced blobs.
 */
import { describe, expect, it } from '@jest/globals';
import {
  BrowserDocumentStore,
  type DocumentStoreBackend,
  type DocumentTxContext,
  type StudioAssetRecord,
  type StudioDocumentIndexEntry,
  type StudioDocumentRecord,
} from '../browserDocumentStore';
import type { BrowserProjectState } from '../browserProjectPersistence';

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function cloneAsset(asset: StudioAssetRecord): StudioAssetRecord {
  return { ...asset, bytes: asset.bytes.slice() };
}

class InMemoryTransactionalBackend implements DocumentStoreBackend {
  docs = new Map<string, StudioDocumentRecord>();
  index = new Map<string, StudioDocumentIndexEntry>();
  assets = new Map<string, StudioAssetRecord>();

  async runTransaction<T>(fn: (tx: DocumentTxContext) => Promise<T>): Promise<T> {
    // Snapshot stores so any thrown error rolls back atomically like IDBTransaction.abort().
    const snapDocs = new Map([...this.docs.entries()].map(([k, v]) => [k, cloneJson(v)]));
    const snapIndex = new Map([...this.index.entries()].map(([k, v]) => [k, cloneJson(v)]));
    const snapAssets = new Map([...this.assets.entries()].map(([k, v]) => [k, cloneAsset(v)]));
    const ctx: DocumentTxContext = {
      getDocument: async (id) => (this.docs.has(id) ? cloneJson(this.docs.get(id)!) : undefined),
      getAllDocuments: async () => [...this.docs.values()].map((d) => cloneJson(d)),
      putDocument: async (rec) => { this.docs.set(rec.projectId, cloneJson(rec)); },
      deleteDocument: async (id) => { this.docs.delete(id); },
      getIndex: async (id) => (this.index.has(id) ? cloneJson(this.index.get(id)!) : undefined),
      getAllIndex: async () => [...this.index.values()].map((e) => cloneJson(e)),
      putIndex: async (entry) => { this.index.set(entry.projectId, cloneJson(entry)); },
      deleteIndex: async (id) => { this.index.delete(id); },
      getAsset: async (id) => (this.assets.has(id) ? cloneAsset(this.assets.get(id)!) : undefined),
      getAllAssets: async () => [...this.assets.values()].map((a) => cloneAsset(a)),
      putAsset: async (a) => { this.assets.set(a.assetId, cloneAsset(a)); },
      deleteAsset: async (id) => { this.assets.delete(id); },
    };
    try {
      return await fn(ctx);
    } catch (err) {
      this.docs = snapDocs;
      this.index = snapIndex;
      this.assets = snapAssets;
      throw err;
    }
  }
}

function twoSceneState(projectId: string, scene2Bars = 4): BrowserProjectState {
  return {
    projectId,
    bpm: 124,
    activeSceneId: 's1',
    updatedAt: '2026-12-29T00:00:00.000Z',
    scenes: {
      s1: { id: 's1', name: 'Intro', bars: 4, timeSignature: '4/4', key: { tonic: 'A', mode: 'minor' }, updatedAt: '2026-12-29T00:00:00.000Z' },
      s2: { id: 's2', name: 'Drop', bars: scene2Bars, timeSignature: '4/4', key: { tonic: 'A', mode: 'minor' }, updatedAt: '2026-12-29T00:00:00.000Z' },
    },
  };
}

describe('BrowserDocumentStore transactional guarantees', () => {
  it('rolls back a mid-transaction interrupted two-scene save, preserving prior revision and tracks', async () => {
    const backend = new InMemoryTransactionalBackend();
    const store = new BrowserDocumentStore(backend);

    const initial = await store.commit({
      projectId: 'song-a',
      name: 'Two Scene Song',
      expectedRevision: 0,
      openingId: 'open-1',
      opId: 'op-init',
      state: twoSceneState('song-a', 4),
      pluginSnapshot: { tracks: [{ id: 't1', name: 'Lead' }], kv: { patch: 'warm-lead' } },
      assetRefs: ['asset-1'],
      newAssets: [{ assetId: 'asset-1', bytes: new Uint8Array([1, 2, 3]), updatedAt: '' }],
    });
    expect(initial).toMatchObject({ ok: true, data: { opId: 'op-init', revision: 1 } });

    const aborted = await store.commit({
      projectId: 'song-a',
      name: 'Two Scene Song (Corrupt)',
      expectedRevision: 1,
      openingId: 'open-1',
      opId: 'op-abort',
      state: { ...twoSceneState('song-a', 8), scenes: { s1: twoSceneState('song-a').scenes.s1! } },
      pluginSnapshot: { tracks: [], kv: {} },
      assetRefs: ['asset-2'],
      newAssets: [{ assetId: 'asset-2', bytes: new Uint8Array([9, 9]), updatedAt: '' }],
      afterWriteDocuments: () => {
        throw new Error('Simulated crash mid-transaction');
      },
    });
    expect(aborted.ok).toBe(false);

    const after = await store.get('song-a');
    expect(after?.revision).toBe(1);
    expect(after?.name).toBe('Two Scene Song');
    expect(Object.keys(after?.state.scenes ?? {})).toEqual(['s1', 's2']);
    expect(after?.pluginSnapshot).toEqual({ tracks: [{ id: 't1', name: 'Lead' }], kv: { patch: 'warm-lead' } });
    expect((await store.listIndex())[0]?.revision).toBe(1);
    expect(await store.getAsset('asset-2')).toBeNull();
  });

  it('leaves zero orphan index entries when Save As aborts mid-transaction', async () => {
    const backend = new InMemoryTransactionalBackend();
    const store = new BrowserDocumentStore(backend);

    await store.commit({
      projectId: 'src',
      name: 'Source',
      expectedRevision: 0,
      openingId: 'open-src',
      opId: 'op-src',
      state: twoSceneState('src'),
      pluginSnapshot: { tracks: [{ id: 't1' }], kv: {} },
    });

    const failedCopy = await store.saveAsAtomic({
      sourceProjectId: 'src',
      targetProjectId: 'copy-1',
      targetName: 'Copy 1',
      targetOpeningId: 'open-copy',
      opId: 'op-copy-fail',
      afterWriteTarget: () => {
        throw new Error('Simulated quota error during Save As');
      },
    });
    expect(failedCopy.ok).toBe(false);
    expect(await store.get('copy-1')).toBeNull();
    expect((await store.listIndex()).map((e) => e.projectId)).toEqual(['src']);

    const okCopy = await store.saveAsAtomic({
      sourceProjectId: 'src',
      targetProjectId: 'copy-1',
      targetName: 'Copy 1',
      targetOpeningId: 'open-copy',
      opId: 'op-copy-ok',
    });
    expect(okCopy.ok).toBe(true);
    expect((await store.listIndex()).map((e) => e.projectId).sort()).toEqual(['copy-1', 'src']);
  });

  it('fences late writes across rapid A -> B -> A reopen with STALE_OPENING', async () => {
    const store = new BrowserDocumentStore(new InMemoryTransactionalBackend());
    await store.commit({
      projectId: 'proj-a',
      name: 'A',
      expectedRevision: 0,
      openingId: 'open-a-1',
      opId: 'op-1',
      state: twoSceneState('proj-a'),
      pluginSnapshot: null,
    });
    // Simulate switching A -> B -> A (fresh openingId)
    const reopened = await store.open('proj-a', 'open-a-2');
    expect(reopened.ok).toBe(true);

    const lateWrite = await store.commit({
      projectId: 'proj-a',
      name: 'A stale',
      expectedRevision: 1,
      openingId: 'open-a-1',
      opId: 'op-late',
      state: twoSceneState('proj-a', 8),
      pluginSnapshot: null,
    });
    expect(lateWrite).toMatchObject({ ok: false, code: 'STALE_OPENING' });
  });

  it('replays duplicate opId idempotently and rejects mismatched expectedRevision', async () => {
    const store = new BrowserDocumentStore(new InMemoryTransactionalBackend());
    const first = await store.commit({
      projectId: 'proj-r',
      name: 'Rev',
      expectedRevision: 0,
      openingId: 'open-1',
      opId: 'op-same',
      state: twoSceneState('proj-r'),
      pluginSnapshot: null,
    });
    expect(first).toMatchObject({ ok: true, data: { opId: 'op-same', revision: 1 } });

    const replay = await store.commit({
      projectId: 'proj-r',
      name: 'Rev',
      expectedRevision: 0,
      openingId: 'open-1',
      opId: 'op-same',
      state: twoSceneState('proj-r', 8),
      pluginSnapshot: null,
    });
    expect(replay).toEqual(first);
    expect((await store.get('proj-r'))?.revision).toBe(1);

    const conflict = await store.commit({
      projectId: 'proj-r',
      name: 'Rev conflict',
      expectedRevision: 0,
      openingId: 'open-1',
      opId: 'op-conflict',
      state: twoSceneState('proj-r', 8),
      pluginSnapshot: null,
    });
    expect(conflict).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  });

  const first = (projectId: string) => ({
    projectId, name: 'Song', expectedRevision: 0, openingId: 'open-1', opId: 'op-1', state: twoSceneState(projectId), pluginSnapshot: null,
  });

  it('leaves what a newer Lab stored as it is, and says so', async () => {
    const backend = new InMemoryTransactionalBackend();
    const store = new BrowserDocumentStore(backend);
    await store.commit(first('song'));
    const newer = { ...backend.docs.get('song')!, schemaVersion: 2, more: 'kept' } as unknown as StudioDocumentRecord;
    backend.docs.set('song', newer);
    const refused = { ok: false, code: 'NEWER_FORMAT', error: expect.stringContaining('newer Lab') };
    expect(await store.open('song', 'open-2')).toEqual(refused);
    expect(await store.commit({ ...first('song'), expectedRevision: 1, opId: 'op-2' })).toEqual(refused);
    expect(await store.saveAsAtomic({ sourceProjectId: 'song', targetProjectId: 'copy', targetName: 'Copy', targetOpeningId: 'open-3', opId: 'op-3' })).toEqual(refused);
    expect([...backend.docs.entries()]).toEqual([['song', newer]]);

    const old = { getItem: (key: string) => (key.endsWith('::other') ? JSON.stringify({ ...twoSceneState('other'), formatVersion: 2 }) : null), setItem: () => undefined, removeItem: () => undefined };
    expect(await store.migrateLegacyProject('other', 'Other', 'open-4', old)).toEqual(refused);
    expect(backend.docs.has('other')).toBe(false);
  });

  it.each([
    ['QuotaExceededError', 'STORAGE_FULL', "Your browser's storage is full"],
    ['SecurityError', 'STORAGE_UNAVAILABLE', 'let this page save'],
    ['VersionError', 'NEWER_FORMAT', 'newer Lab'],
    ['AbortError', 'ABORTED', 'the browser stopped it'],
  ])('a browser that answers %s is told as %s, in words', async (name, code, words) => {
    const store = new BrowserDocumentStore({ runTransaction: async () => { throw new DOMException('the browser stopped it', name); } });
    expect(await store.commit(first('song'))).toEqual({ ok: false, code, error: expect.stringContaining(words) });
  });

  it('a browser without a database is told as one', async () => {
    expect(typeof indexedDB).toBe('undefined');
    expect(await new BrowserDocumentStore().commit(first('song'))).toMatchObject({ ok: false, code: 'STORAGE_UNAVAILABLE', error: expect.stringContaining('private window') });
  });

  it('garbage collects only unreferenced assets', async () => {
    const store = new BrowserDocumentStore(new InMemoryTransactionalBackend());
    await store.commit({
      projectId: 'proj-gc',
      name: 'GC',
      expectedRevision: 0,
      openingId: 'open-gc',
      opId: 'op-gc-1',
      state: twoSceneState('proj-gc'),
      pluginSnapshot: null,
      assetRefs: ['keep-me', 'drop-later'],
      newAssets: [
        { assetId: 'keep-me', bytes: new Uint8Array([1]), updatedAt: '' },
        { assetId: 'drop-later', bytes: new Uint8Array([2]), updatedAt: '' },
      ],
    });
    await store.commit({
      projectId: 'proj-gc',
      name: 'GC',
      expectedRevision: 1,
      openingId: 'open-gc',
      opId: 'op-gc-2',
      state: twoSceneState('proj-gc'),
      pluginSnapshot: null,
      assetRefs: ['keep-me'],
    });
    const gc = await store.collectUnreferencedAssets();
    expect(gc).toEqual({ ok: true, data: ['drop-later'] });
    expect(await store.getAsset('keep-me')).not.toBeNull();
    expect(await store.getAsset('drop-later')).toBeNull();
  });
});
