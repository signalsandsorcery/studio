/**
 * @jest-environment node
 *
 * S-502 r3 (mgmt re-read, S7 mutant 6): the session's own `freshDocumentId` hook (core-project-session.ts
 * `defaultCoreProjectSessionDeps`) drops the fresh id's in-flight arrangement chunks, not only the store when called
 * directly. The engine-facing pieces of the default deps are stubbed; nothing else is built.
 */
import { describe, it, expect, afterEach, jest } from '@jest/globals';

jest.mock('../core-project-client', () => ({ engineCoreProjectClient: jest.fn(() => ({})) }));
jest.mock('../core-document-runtime', () => ({ coreDocumentHooksFor: jest.fn(() => ({})) }));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { defaultCoreProjectSessionDeps } from '../core-project-session';
import { InFlightChunkStore, _setInFlightChunkStoreForTests } from '../core-arrangement-remote';
import { CoreCloudSyncStore, _setCoreCloudSyncStoreForTests } from '../core-cloud-identity';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 's502-fresh-'));

afterEach(() => {
  _setInFlightChunkStoreForTests(null);
  _setCoreCloudSyncStoreForTests(null);
});

describe('the session hook for a fresh documentId', () => {
  it('drops the fresh id\'s in-flight records (and keeps other ids\')', () => {
    const store = new InFlightChunkStore(path.join(tmp, 'inflight.json'));
    const due = (documentId: string) => ({ v: 1 as const, kind: 'resyncDue' as const, documentId, arrangementId: 'a', packagePath: null, why: 'x', cloudBatchId: null, finished: [], cursor: null, savedAt: '' });
    store.put(due('fresh'));
    store.put(due('kept'));
    _setInFlightChunkStoreForTests(store);
    _setCoreCloudSyncStoreForTests(new CoreCloudSyncStore(path.join(tmp, 'sync.json')));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const deps = defaultCoreProjectSessionDeps();
    deps.freshDocumentId?.('fresh');
    expect(store.get('fresh', 'a')).toBeNull();
    expect(store.get('kept', 'a')).not.toBeNull();
  });
});
