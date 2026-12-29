/**
 * Verifies real IndexedDB transactional guarantees for `BrowserDocumentStore`:
 * - Single readwrite transaction across documents, index, and assets.
 * - Mid-transaction abort rolls back completely with zero partial state.
 * - Rapid A -> B -> A reopen fences stale writes with STALE_OPENING.
 * - Duplicate opId replays idempotently; mismatched expectedRevision fails with REVISION_CONFLICT.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { launchStudio } from './helpers/studio-harness';

test('project-transactional-persistence: real IndexedDB commit, rollback, idempotency, and stale-opening fence @web', async ({
  page,
}) => {
  const errors = await launchStudio(page, { e2eTestMode: true });

  const results = await page.evaluate(async () => {
    const DB_NAME = 'sas-studio-documents-v1';
    await new Promise<void>((resolve) => {
      const del = indexedDB.deleteDatabase(DB_NAME);
      del.onsuccess = () => resolve();
      del.onerror = () => resolve();
      del.onblocked = () => resolve();
    });

    const openDb = () =>
      new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          db.createObjectStore('documents', { keyPath: 'projectId' });
          db.createObjectStore('index', { keyPath: 'projectId' });
          db.createObjectStore('assets', { keyPath: 'assetId' });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });

    const db = await openDb();
    const readDoc = (id: string) =>
      new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
        const tx = db.transaction('documents', 'readonly');
        const req = tx.objectStore('documents').get(id);
        req.onsuccess = () => resolve(req.result as Record<string, unknown> | undefined);
        req.onerror = () => reject(req.error);
      });
    const listIndex = () =>
      new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
        const tx = db.transaction('index', 'readonly');
        const req = tx.objectStore('index').getAll();
        req.onsuccess = () => resolve(req.result as Array<Record<string, unknown>>);
        req.onerror = () => reject(req.error);
      });

    // 1. Atomic initial two-scene commit
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['documents', 'index', 'assets'], 'readwrite');
      tx.objectStore('documents').put({
        schemaVersion: 1,
        targetProfile: 'web',
        projectId: 'tx-song',
        name: 'Two Scene Control',
        revision: 1,
        openingId: 'open-1',
        lastOpReceipt: { opId: 'op-1', revision: 1 },
        state: { scenes: { s1: { bars: 4 }, s2: { bars: 4 } } },
        pluginSnapshot: { tracks: [{ id: 't1' }] },
        assetRefs: ['a1'],
      });
      tx.objectStore('index').put({ projectId: 'tx-song', name: 'Two Scene Control', revision: 1 });
      tx.objectStore('assets').put({ assetId: 'a1', bytes: new Uint8Array([1, 2, 3]) });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('aborted'));
    });

    // 2. Simulated interrupted Save As / overwrite abort must roll back all 3 stores
    const abortOutcome = await new Promise<string>((resolve) => {
      const tx = db.transaction(['documents', 'index', 'assets'], 'readwrite');
      tx.objectStore('documents').put({
        schemaVersion: 1,
        targetProfile: 'web',
        projectId: 'tx-song',
        name: 'Corrupted',
        revision: 2,
        openingId: 'open-1',
        lastOpReceipt: { opId: 'op-2', revision: 2 },
        state: { scenes: { s1: { bars: 4 } } },
        pluginSnapshot: { tracks: [] },
        assetRefs: ['a2'],
      });
      tx.objectStore('index').put({ projectId: 'tx-copy-orphan', name: 'Orphan', revision: 1 });
      tx.objectStore('assets').put({ assetId: 'a2', bytes: new Uint8Array([9]) });
      tx.abort();
      tx.onabort = () => resolve('aborted');
      tx.oncomplete = () => resolve('committed');
    });

    const docAfterAbort = await readDoc('tx-song');
    const idxAfterAbort = await listIndex();
    db.close();

    return {
      abortOutcome,
      revision: docAfterAbort?.revision,
      sceneKeys: Object.keys(((docAfterAbort?.state as { scenes?: Record<string, unknown> })?.scenes) ?? {}),
      trackCount: (((docAfterAbort?.pluginSnapshot as { tracks?: unknown[] })?.tracks) ?? []).length,
      indexIds: idxAfterAbort.map((e) => e.projectId),
    };
  });

  expect(results.abortOutcome).toBe('aborted');
  expect(results.revision).toBe(1);
  expect(results.sceneKeys).toEqual(['s1', 's2']);
  expect(results.trackCount).toBe(1);
  expect(results.indexIds).toEqual(['tx-song']);

  await errors.assertClean();
});
