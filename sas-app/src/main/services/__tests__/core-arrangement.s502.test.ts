/**
 * @jest-environment node
 *
 * S-502 (L5 S7): the arrangement on core projects, against a fake core in the shapes of sas-engine-core l2-package
 * 1c723cd (fixtures/core-s7-fake-core.ts):
 *   - D12 batch ids (launch nonce, remote chunk ids), exact re-sends, replays, re-bases, the resync resolutions;
 *   - obligation 8: the in-flight remote chunk persisted before the send, re-sent exactly, resolved only as the
 *     amendment says; no epoch on arrangement steps (doc 12 §8.4);
 *   - D13 set reverts in parts and the Undo chain by `undoTop.seq` (obligation 7);
 *   - the catalog as the core builds it; the project's arrangement from the snapshot's list (S-516, KI-7);
 *   - the lyrics tools, the host's outline / bus / lyrics methods, and the D28 reconcile at open;
 *   - the legacy pins: a client without a minter sends what S-477 sent; no core project → nothing here runs.
 */
import { runInExecuteContext } from '../execute-context';
import { LOCAL_OWNER_ACTOR } from '../../../shared/types/actor';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { replaceDocOps } from '@signalsandsorcery/arranger-contract';
import { ArrangementDocClient, noteArrangementSessionChanged } from '../../../audio-engine/arrangement-doc-client';
import {
  BatchIdMinter,
  base32,
  isBatchId,
  mintLaunchNonce,
  remoteChunkBatchId,
} from '../../../audio-engine/arrangement-batch-ids';
import { ARRANGEMENT_ID, BASS_BUS, FakeCoreS7, labelOp, listingWith } from './fixtures/core-s7-fake-core';
import { _setCoreMeterEngineForTests, SILENT_DB } from '../core-host-methods';
import { readBoundSongLyrics } from '../plugin-host-mixins/song-lyrics';
import { getCurrentCoreProject, setCurrentCoreProject, type CoreProjectState } from '../core-project-state';
import { installFakeCoreS6, uninstallFakeCoreS6 } from './fixtures/core-s6-fake-core';
import { IDS } from './fixtures/core-s3-transcripts';
import { CoreRemoteApplier, InFlightChunkStore, isResyncDue, RESYNC_LABEL } from '../core-arrangement-remote';
import {
  _setCoreArrangementClientForTests,
  _setCoreArrangementListingForTests,
  afterCoreArrangementOpen,
  coreArrangementIdsOf,
  coreProjectArrangementId,
  coreSceneCatalog,
  readCoreArrangement,
  type CoreArrangementSessionDeps,
} from '../core-arrangement-doc';
import { activeCoreDocument } from '../core-document-runtime';
import { coreAppDataOnClose, coreAppDataOnEvent } from '../core-app-data';
import { readCoreSongLyrics, writeCoreSongLyrics } from '../core-song-lyrics';
import { CORE_LYRICS_TOOL_HANDLERS } from '../../tools/core/core-lyrics-handlers';
import { lyricsOwnershipFailure } from '../arranger/song-lyrics-plan';
import { CORE_ARRANGEMENT_TOOL_HANDLERS } from '../../tools/core/core-arrangement-handlers';
import { CORE_HOST_HANDLERS, type CoreHostCall } from '../core-host-methods';
import { PACKAGE_PATH, PROJECT_REF_ID } from './fixtures/core-s3-transcripts';
import { _setInFlightChunkStoreForTests, dropInFlightForFreshDocumentId } from '../core-arrangement-remote';
import { arrangementDocClientOf } from '../../../audio-engine/arrangement-doc-client';

/** The open state after-open steps take (identity settled, read-write). */
const OPEN_STATE = { id: PROJECT_REF_ID, uuid: IDS.project, path: PACKAGE_PATH, readOnly: false, identity: { state: 'ok' } as never };
import { runAsSongLyricsPluginWriter } from '../arranger/song-lyrics-service';
import { assertNoEpochOnArrangementStep, intentBatchIdentity, intentBatchParams, resolveIntentBatchReply } from '../core-intent-batch';
import type { SongLyrics } from '../../../shared/types/song-lyrics.types';

const NONCE = 'abcdefghijklmnopqrst';
/** The cloud's monotonic order of each test batch (per arrangement). */
const ORDER: Record<string, number> = { cb1: 1, cb2: 2, cb3: 3, cb4: 4, old: 5, new: 6, cb5: 7, cb6: 8, cb7: 9, big: 10 };
const ord = (id: string): number => ORDER[id] ?? 1;
const noSleep = async (): Promise<void> => undefined;

let fake: FakeCoreS7;
let tmp: string;

function client(opts: { minter?: boolean } = {}): ArrangementDocClient {
  return new ArrangementDocClient(() => fake, { ...(opts.minter === false ? {} : { batchIds: new BatchIdMinter(NONCE) }), sleep: noSleep, log: () => undefined });
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  fake = installFakeCoreS6(new FakeCoreS7()) as FakeCoreS7;
  fake.forwardEventsTo(coreAppDataOnEvent);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 's502-'));
  _setCoreArrangementListingForTests(() => listingWith([ARRANGEMENT_ID]));
  noteArrangementSessionChanged();
});

afterEach(() => {
  coreAppDataOnClose();
  _setCoreArrangementClientForTests(null);
  _setCoreArrangementListingForTests(null);
  uninstallFakeCoreS6();
  fs.rmSync(tmp, { recursive: true, force: true });
  jest.restoreAllMocks();
});

// ---------------------------------------------------------------------------------------------------------------

describe('batch ids (D12 Uniqueness, obligation 8)', () => {
  it('a launch nonce is 20 base32 characters of entropy and never repeats across launches', () => {
    const a = mintLaunchNonce();
    const b = mintLaunchNonce();
    expect(a).toMatch(/^[a-z2-7]{20}$/);
    expect(a).not.toBe(b);
    expect(base32(Uint8Array.from([0xff, 0x00]))).toBe('74aa');
  });

  it('own ids are <nonce>:<counter>; remote chunk ids name the cloud batch and the op range', () => {
    const m = new BatchIdMinter(NONCE);
    expect([m.next(), m.next()]).toEqual([`${NONCE}:1`, `${NONCE}:2`]);
    expect(remoteChunkBatchId('b-42', 0, 16383)).toBe('remote:b-42:0-16383');
    expect(remoteChunkBatchId('b-42', 16384, 20000)).not.toBe(remoteChunkBatchId('b-42', 0, 16383));
  });

  it('a cloud id outside the grammar or too long is hashed, and the result always fits', () => {
    const long = remoteChunkBatchId('x'.repeat(80), 0, 9);
    const spaced = remoteChunkBatchId('has spaces/and slashes', 0, 9);
    for (const id of [long, spaced]) {
      expect(isBatchId(id)).toBe(true);
      expect(id).toMatch(/^remote:[a-z2-7]{26}:0-9$/);
    }
    expect(remoteChunkBatchId('x'.repeat(80), 0, 9)).toBe(long);
    expect(() => remoteChunkBatchId('b', 5, 4)).toThrow(RangeError);
  });
});

describe('the client with batch ids (D12, obligations 6-8)', () => {
  it('every step carries a batchId and its firstBaseSeq, and no epoch (doc 12 §8.4)', async () => {
    const c = client();
    const r = await c.applyOps(ARRANGEMENT_ID, [labelOp(fake, 0, 'Intro')], { source: 'edit', label: 'Label' });
    expect(r.ok).toBe(true);
    await c.undo(ARRANGEMENT_ID);
    const steps = fake.arrCalls.filter((x) => x.method !== 'arrangement.getDoc');
    expect(steps.map((x) => x.method)).toEqual(['arrangement.applyOps', 'arrangement.undo']);
    expect(steps[0].params).toMatchObject({ batchId: `${NONCE}:1`, firstBaseSeq: 1, baseSeq: 1 });
    expect(steps[1].params).toMatchObject({ batchId: `${NONCE}:2`, firstBaseSeq: 2, baseSeq: 2 });
    for (const s of steps) expect(() => assertNoEpochOnArrangementStep(s.params)).not.toThrow();
  });

  it('legacy pin: a client without a minter sends exactly the S-477 params (no batchId, no firstBaseSeq)', async () => {
    const c = client({ minter: false });
    await c.applyOps(ARRANGEMENT_ID, [labelOp(fake, 0, 'Intro')], { source: 'edit' });
    const step = fake.arrCalls.find((x) => x.method === 'arrangement.applyOps');
    expect(step?.params).not.toHaveProperty('batchId');
    expect(step?.params).not.toHaveProperty('firstBaseSeq');
  });

  it('a lost reply, then retry: the core replays, nothing applies twice, the next base is currentHeadSeq', async () => {
    const c = client();
    fake.arrCommitThenTimeout = true;
    const first = await c.applyOps(ARRANGEMENT_ID, [labelOp(fake, 0, 'Intro')], { source: 'edit', label: 'Label' });
    expect(first.ok).toBe(false);
    expect(first.fate?.kind).toBe('uncertain');
    expect(fake.rows).toHaveLength(1);
    // Another writer moves the head before the retry: the retry re-bases and still replays.
    fake.foreignEdit([labelOp(fake, 1, 'Other')]);
    const again = await c.retry(first);
    expect(again.ok).toBe(true);
    expect(again.replayed).toBe(true);
    expect(fake.rows).toHaveLength(2);
    expect(c.knownHeadSeq(ARRANGEMENT_ID)).toBe(fake.arrHead);
    const sent = fake.arrCalls.filter((x) => x.method === 'arrangement.applyOps');
    expect(new Set(sent.map((x) => x.params.batchId)).size).toBe(1);
    expect(sent.every((x) => x.params.firstBaseSeq === 1)).toBe(true);
  });

  it('a retry of a step that never committed applies it once on the moved head', async () => {
    const c = client();
    fake.arrFailNext = { method: 'arrangement.applyOps', errorCode: 'RPC_TIMEOUT', error: 'timed out' };
    const first = await c.applyOps(ARRANGEMENT_ID, [labelOp(fake, 0, 'Intro')], { source: 'edit' });
    fake.foreignEdit([labelOp(fake, 1, 'Other')]);
    const again = await c.retry(first);
    expect(again.ok).toBe(true);
    expect(again.replayed).toBeUndefined();
    expect(fake.rows.filter((r) => r.label !== 'Foreign')).toHaveLength(1);
  });

  it('BATCH_ID_EXPIRED / BATCH_ID_REUSED resolve as resync, never a fresh id', async () => {
    for (const errorCode of ['BATCH_ID_EXPIRED', 'BATCH_ID_REUSED']) {
      const c = client();
      fake.arrFailNext = { method: 'arrangement.applyOps', errorCode, error: errorCode };
      const r = await c.applyOps(ARRANGEMENT_ID, [labelOp(fake, 0, 'Intro')], { source: 'edit' });
      expect(r.resolution).toBe('resync');
      expect(r.resend).toBeUndefined();
    }
  });

  it('r2 N9: -32602 is a resync only for an exact re-send, and never for a D13 bound or scan refusal', async () => {
    const c = client();
    fake.arrFailNext = { method: 'arrangement.applyOps', errorCode: 'INVALID_PARAMS', error: 'bad ops', details: { pointer: '/ops/0' } };
    const own = await c.applyOps(ARRANGEMENT_ID, [labelOp(fake, 0, 'Intro')], { source: 'edit' });
    expect(own.resolution).toBeUndefined();
    const req = { method: 'arrangement.applyOps' as const, params: { arrangementId: ARRANGEMENT_ID, baseSeq: fake.arrHead, ops: [labelOp(fake, 0, 'X')], source: 'remote' as const, batchId: 'remote:z:0-0', firstBaseSeq: fake.arrHead } };
    fake.arrFailNext = { method: 'arrangement.applyOps', errorCode: 'INVALID_PARAMS', error: 'bad', details: { pointer: '/batchId' } };
    expect((await c.sendExact(req)).resolution).toBe('resync');
    fake.arrFailNext = { method: 'arrangement.applyOps', errorCode: 'INVALID_PARAMS', error: 'bound', details: { pointer: '/seqs', fits: 2 } };
    expect((await c.sendExact({ ...req, params: { ...req.params, batchId: 'remote:z:1-1' } })).resolution).toBeUndefined();
  });

  it('r2 S7.3: an exact re-send re-bases more than once (other writers keep moving the head)', async () => {
    const c = client();
    let moves = 3;
    fake.beforeStep = (): boolean => {
      fake.foreignEdit([labelOp(fake, 2, `Desk ${moves}`)]);
      return --moves > 0;
    };
    const req = { method: 'arrangement.applyOps' as const, params: { arrangementId: ARRANGEMENT_ID, baseSeq: 1, ops: [labelOp(fake, 0, 'Phone')], source: 'remote' as const, batchId: 'remote:m:0-0', firstBaseSeq: 1 } };
    const r = await c.sendExact(req);
    expect(r.ok).toBe(true);
    const sent = fake.arrCalls.filter((x) => x.method === 'arrangement.applyOps');
    expect(sent.length).toBe(4);
    expect(sent.every((x) => x.params.firstBaseSeq === 1 && x.params.batchId === 'remote:m:0-0')).toBe(true);
  });

  it('r2 N4: still mismatching past the re-base bound is unresolved (retryable, resend), not refused', async () => {
    const c = client();
    fake.beforeStep = (): boolean => {
      fake.foreignEdit([labelOp(fake, 2, `Desk ${fake.arrHead}`)]);
      return true;
    };
    const req = { method: 'arrangement.applyOps' as const, params: { arrangementId: ARRANGEMENT_ID, baseSeq: 1, ops: [labelOp(fake, 0, 'Phone')], source: 'remote' as const, batchId: 'remote:n:0-0', firstBaseSeq: 1 } };
    const r = await c.sendExact(req);
    fake.beforeStep = null;
    expect(r.ok).toBe(false);
    expect(r.retryable).toBe(true);
    expect(r.resend).toBeDefined();
  });

  it('r2 S7.4: BATCH_IN_FLIGHT is re-sent like busy within the bound', async () => {
    const c = client();
    fake.arrFailNext = { method: 'arrangement.applyOps', errorCode: 'BATCH_IN_FLIGHT', error: 'in flight' };
    const r = await c.applyOps(ARRANGEMENT_ID, [labelOp(fake, 0, 'Intro')], { source: 'edit' });
    expect(r.ok).toBe(true);
    expect(r.busyRetries).toBe(1);
  });

  it('r2: redo carries a batch id and replays after a lost reply', async () => {
    const c = client();
    await c.applyOps(ARRANGEMENT_ID, [labelOp(fake, 0, 'Intro')], { source: 'edit', label: 'L' });
    await c.undo(ARRANGEMENT_ID);
    fake.arrCommitThenTimeout = true;
    const first = await c.redo(ARRANGEMENT_ID);
    expect(first.fate?.kind).toBe('uncertain');
    const rows = fake.rows.length;
    const again = await c.retry(first);
    expect(again.replayed).toBe(true);
    expect(fake.rows.length).toBe(rows);
  });

  it('r2 N2: a request carrying firstBaseEpoch is never sent', async () => {
    const c = client();
    const req = { method: 'arrangement.applyOps' as const, params: { arrangementId: ARRANGEMENT_ID, baseSeq: 1, ops: [], source: 'remote' as const, batchId: 'remote:e:0-0', firstBaseSeq: 1, firstBaseEpoch: '0123456789abcdef' } as never };
    const before = fake.arrCalls.length;
    const r = await c.sendExact(req);
    expect(r.errorCode).toBe('CLIENT_EPOCH_ON_ARRANGEMENT');
    expect(fake.arrCalls.length).toBe(before);
  });

  it('r2 N1: a second minter for the same connection throws instead of silently stripping ids', () => {
    const t = new FakeCoreS7();
    arrangementDocClientOf(t, { batchIds: new BatchIdMinter(NONCE) });
    expect(() => arrangementDocClientOf(t, { batchIds: new BatchIdMinter('zzzzzzzzzzzzzzzzzzzz') })).toThrow();
  });

  it('BATCH_IN_FLIGHT is never terminal: past the bound it says stillWorking and keeps the id', async () => {
    const c = new ArrangementDocClient(() => fake, { batchIds: new BatchIdMinter(NONCE), sleep: noSleep, log: () => undefined, backoff: { delaysMs: [1], deadlineMs: 0 } });
    fake.arrFailNext = { method: 'arrangement.applyOps', errorCode: 'BATCH_IN_FLIGHT', error: 'in flight' };
    const r = await c.applyOps(ARRANGEMENT_ID, [labelOp(fake, 0, 'Intro')], { source: 'edit' });
    expect(r.stillWorking).toBe(true);
    const again = await c.retry(r);
    expect(again.ok).toBe(true);
    expect(again.batchId).toBe(r.batchId);
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('the in-flight remote chunk (obligation 8)', () => {
  function applier(extra: Partial<ConstructorParameters<typeof CoreRemoteApplier>[0]> = {}): { a: CoreRemoteApplier; store: InFlightChunkStore; c: ArrangementDocClient } {
    const store = new InFlightChunkStore(path.join(tmp, 'inflight.json'));
    const c = client();
    return { a: new CoreRemoteApplier({ client: c, store, packagePath: PACKAGE_PATH, log: () => undefined, ...extra }), store, c };
  }

  it('is persisted before the send, cleared on the commit, and carries remote:<cloud>:<range>', async () => {
    const { a, store } = applier();
    let seenDuringSend: unknown = null;
    const orig = fake.arrangementApplyOps.bind(fake);
    fake.arrangementApplyOps = async (p) => {
      seenDuringSend = store.get(IDS.project, ARRANGEMENT_ID);
      return orig(p);
    };
    const out = await a.applyCloudBatch({ documentId: IDS.project, arrangementId: ARRANGEMENT_ID, cloudBatchId: 'cb1', cloudOrder: ord('cb1'), ops: [labelOp(fake, 0, 'Phone')], label: '1 change from your iPhone' });
    expect(out.kind).toBe('applied');
    expect(seenDuringSend).toMatchObject({ kind: 'batch', cloudBatchId: 'cb1', current: { batchId: 'remote:cb1:0-0', firstBaseSeq: 1, firstOp: 0, lastOp: 0 } });
    // r2 S3: a tombstone, not a delete.
    expect(store.get(IDS.project, ARRANGEMENT_ID)).toMatchObject({ kind: 'batch', done: true, current: null, finished: ['cb1'], chunkFirstBaseSeqs: [1] });
    expect(fake.rows[0].source).toBe('remote');
  });

  it('a lost reply leaves it in flight; resume (even in a new launch) re-sends it exactly and the core replays', async () => {
    const { a, store } = applier();
    fake.arrCommitThenTimeout = true;
    const out = await a.applyCloudBatch({ documentId: IDS.project, arrangementId: ARRANGEMENT_ID, cloudBatchId: 'cb1', cloudOrder: ord('cb1'), ops: [labelOp(fake, 0, 'Phone')] });
    expect(out.kind).toBe('pending');
    const persisted = store.get(IDS.project, ARRANGEMENT_ID);
    expect(persisted).toMatchObject({ current: { batchId: 'remote:cb1:0-0', firstBaseSeq: 1 } });
    // A new launch: a new client (new nonce), the store re-read from disk.
    fake.foreignEdit([labelOp(fake, 1, 'Desk')]);
    noteArrangementSessionChanged();
    const relaunch = new CoreRemoteApplier({ client: new ArrangementDocClient(() => fake, { batchIds: new BatchIdMinter('zzzzzzzzzzzzzzzzzzzz'), sleep: noSleep, log: () => undefined }), store: new InFlightChunkStore(path.join(tmp, 'inflight.json')), packagePath: PACKAGE_PATH, log: () => undefined });
    const r = await relaunch.resume(IDS.project, ARRANGEMENT_ID);
    expect(r).toMatchObject({ kind: 'applied', chunks: 1, replayed: 1 });
    expect(fake.rows.filter((x) => x.source === 'remote')).toHaveLength(1);
    const resent = fake.arrCalls.filter((x) => x.method === 'arrangement.applyOps' && x.params.batchId === 'remote:cb1:0-0');
    expect(resent.every((x) => x.params.firstBaseSeq === 1)).toBe(true);
    expect(new InFlightChunkStore(path.join(tmp, 'inflight.json')).get(IDS.project, ARRANGEMENT_ID)).toMatchObject({ done: true });
  });

  it('busy never resolves it: re-sent with the same id', async () => {
    const { a } = applier();
    fake.busyTimes = 2;
    const out = await a.applyCloudBatch({ documentId: IDS.project, arrangementId: ARRANGEMENT_ID, cloudBatchId: 'cb2', cloudOrder: ord('cb2'), ops: [labelOp(fake, 0, 'Phone')] });
    expect(out.kind).toBe('applied');
    const sent = fake.arrCalls.filter((x) => x.method === 'arrangement.applyOps');
    expect(sent.length).toBe(3);
    expect(new Set(sent.map((x) => x.params.batchId))).toEqual(new Set(['remote:cb2:0-0']));
  });

  it('EXPIRED with no cloud document to read: the resync is recorded as due, never faked', async () => {
    const { a, store } = applier();
    fake.arrFailNext = { method: 'arrangement.applyOps', errorCode: 'BATCH_ID_EXPIRED', error: 'expired', details: { reason: 'aheadOfHead' } };
    const out = await a.applyCloudBatch({ documentId: IDS.project, arrangementId: ARRANGEMENT_ID, cloudBatchId: 'cb3', cloudOrder: ord('cb3'), ops: [labelOp(fake, 0, 'Phone')] });
    expect(out.kind).toBe('resync_due');
    const rec = store.get(IDS.project, ARRANGEMENT_ID);
    expect(rec && isResyncDue(rec)).toBe(true);
    expect(fake.rows).toHaveLength(0);
  });

  it('REUSED with the cloud document: resynchronised by value as ONE remote batch (idempotent)', async () => {
    const cloudDoc = JSON.parse(JSON.stringify(fake.arrDoc));
    const first = fake.instanceIds()[0] as string;
    (cloudDoc.instances[first] as { label?: string }).label = 'From the cloud';
    const resyncs: string[] = [];
    const { a, store, c } = applier({
      fetchCloudDoc: async () => ({ doc: cloudDoc, cursor: 40 }),
      sendResync: async (arr, ops, label) => {
        resyncs.push(label);
        const r = await c.applyRemote(arr, ops, { label });
        return { ok: r.ok, applied: r.applied.length };
      },
    });
    fake.arrFailNext = { method: 'arrangement.applyOps', errorCode: 'BATCH_ID_REUSED', error: 'reused' };
    const out = await a.applyCloudBatch({ documentId: IDS.project, arrangementId: ARRANGEMENT_ID, cloudBatchId: 'cb4', cloudOrder: ord('cb4'), ops: [labelOp(fake, 0, 'Phone')] });
    expect(out).toMatchObject({ kind: 'resynced' });
    expect(resyncs).toEqual([RESYNC_LABEL]);
    expect(store.get(IDS.project, ARRANGEMENT_ID)).toMatchObject({ kind: 'batch', done: true, finished: ['cb4'] });
    expect((fake.arrDoc?.instances[first as keyof typeof fake.arrDoc.instances] as { label?: string }).label).toBe('From the cloud');
    // By value: nothing left to apply.
    expect(replaceDocOps(fake.arrDoc as never, cloudDoc)).toEqual([]);
  });

  it('r2 S3: a re-delivered finished batch is answered by the tombstone and never sent again', async () => {
    const { a } = applier();
    const input = { documentId: IDS.project, arrangementId: ARRANGEMENT_ID, cloudBatchId: 'cb5', cloudOrder: ord('cb5'), ops: [labelOp(fake, 0, 'Phone')] };
    expect((await a.applyCloudBatch(input)).kind).toBe('applied');
    const sent = fake.arrCalls.filter((x) => x.method === 'arrangement.applyOps').length;
    fake.foreignEdit([labelOp(fake, 1, 'Desk')]);
    await expect(a.applyCloudBatch(input)).resolves.toMatchObject({ kind: 'applied', chunks: 0, alreadyApplied: true });
    expect(fake.arrCalls.filter((x) => x.method === 'arrangement.applyOps').length).toBe(sent);
  });

  it('r2 S3/S7.5: a two-chunk batch; a crash between the chunks resumes at chunk 2 with its own id, never re-sending chunk 1', async () => {
    const { a, store } = applier();
    const n = 16_384 + 2;
    const ops = Array.from({ length: n }, (_v, i) => labelOp(fake, i % 3, `L${i}`));
    // Chunk 1 commits; chunk 2's reply is lost (the "crash" after its send).
    const real = fake.arrangementApplyOps.bind(fake);
    let sends = 0;
    fake.arrangementApplyOps = async (p) => {
      sends += 1;
      if (sends === 2) fake.arrCommitThenTimeout = true;
      return real(p);
    };
    const first = await a.applyCloudBatch({ documentId: IDS.project, arrangementId: ARRANGEMENT_ID, cloudBatchId: 'big', cloudOrder: ord('big'), ops });
    fake.arrangementApplyOps = real;
    expect(first.kind).toBe('pending');
    expect(store.get(IDS.project, ARRANGEMENT_ID)).toMatchObject({ nextOp: 16_384, current: { batchId: 'remote:big:16384-16385', firstOp: 16_384 } });
    const again = await applier().a.applyCloudBatch({ documentId: IDS.project, arrangementId: ARRANGEMENT_ID, cloudBatchId: 'big', cloudOrder: ord('big'), ops });
    expect(again).toMatchObject({ kind: 'applied', chunks: 1, replayed: 1 });
    const ids = fake.arrCalls.filter((x) => x.method === 'arrangement.applyOps').map((x) => x.params.batchId);
    expect(ids.filter((i) => i === 'remote:big:0-16383')).toHaveLength(1);
    expect(fake.rows.filter((r) => r.source === 'remote')).toHaveLength(2);
    void store;
    expect(new InFlightChunkStore(path.join(tmp, 'inflight.json')).get(IDS.project, ARRANGEMENT_ID)).toMatchObject({ done: true, chunkCount: 2, chunkFirstBaseSeqs: [1, 2] });
  });

  it('r2 S3: another batch part-way blocks a new one (nothing is sent past it)', async () => {
    const { a, store } = applier();
    store.put({ v: 1, kind: 'batch', documentId: IDS.project, arrangementId: ARRANGEMENT_ID, packagePath: PACKAGE_PATH, cloudBatchId: 'old', totalOps: 20_000, chunkCount: 2, nextOp: 16_384, current: null, chunkFirstBaseSeqs: [1], done: false, finished: [], cloudOrder: 5, cursor: null, savedAt: '' });
    await expect(a.applyCloudBatch({ documentId: IDS.project, arrangementId: ARRANGEMENT_ID, cloudBatchId: 'new', cloudOrder: ord('new'), ops: [labelOp(fake, 0, 'x')] })).resolves.toEqual({ kind: 'blocked', cloudBatchId: 'old', nextOp: 16_384 });
    expect(fake.arrCalls.filter((x) => x.method === 'arrangement.applyOps')).toHaveLength(0);
  });

  it('r2 S3: a commit advances the record only if it still names that chunk (another applier\'s record is never cleared)', async () => {
    const { a, store } = applier();
    const real = fake.arrangementApplyOps.bind(fake);
    fake.arrangementApplyOps = async (p) => {
      const r = await real(p);
      // Another applier replaced the record while this reply was on its way.
      store.put({ v: 1, kind: 'resyncDue', documentId: IDS.project, arrangementId: ARRANGEMENT_ID, packagePath: PACKAGE_PATH, why: 'other', cloudBatchId: null, finished: [], cursor: null, savedAt: '' });
      return r;
    };
    const out = await a.applyCloudBatch({ documentId: IDS.project, arrangementId: ARRANGEMENT_ID, cloudBatchId: 'cb6', cloudOrder: ord('cb6'), ops: [labelOp(fake, 0, 'x')] });
    expect(out.kind).toBe('superseded');
    expect(store.get(IDS.project, ARRANGEMENT_ID)).toMatchObject({ kind: 'resyncDue', why: 'other' });
  });

  it('r2 S4: an unreadable store is set aside and every arrangement then owes a resync, said once', () => {
    const file = path.join(tmp, 'inflight.json');
    fs.writeFileSync(file, '{not json');
    const said: string[] = [];
    const store = new InFlightChunkStore(file, (m) => said.push(m));
    expect(store.get(IDS.project, ARRANGEMENT_ID)).toMatchObject({ kind: 'resyncDue' });
    expect(store.get('other-doc', 'other-arr')).toMatchObject({ kind: 'resyncDue' });
    expect(said).toHaveLength(1);
    expect(fs.readdirSync(tmp).some((f) => f.startsWith('inflight.json.unreadable-'))).toBe(true);
    // A fresh process still sees the marker (it was persisted).
    expect(new InFlightChunkStore(file, () => undefined).get(IDS.project, ARRANGEMENT_ID)).toMatchObject({ kind: 'resyncDue' });
  });

  it('r2 N6: a record of another version reads as a due resync', () => {
    const file = path.join(tmp, 'inflight.json');
    fs.writeFileSync(file, JSON.stringify({ [`${IDS.project}/${ARRANGEMENT_ID}`]: { v: 2, kind: 'batch', documentId: IDS.project, arrangementId: ARRANGEMENT_ID } }));
    expect(new InFlightChunkStore(file).get(IDS.project, ARRANGEMENT_ID)).toMatchObject({ kind: 'resyncDue' });
  });

  it('r2 S5: a record of another package is never sent; a project change stops the send', async () => {
    const { a, store } = applier();
    fake.arrCommitThenTimeout = true;
    await a.applyCloudBatch({ documentId: IDS.project, arrangementId: ARRANGEMENT_ID, cloudBatchId: 'cb7', cloudOrder: ord('cb7'), ops: [labelOp(fake, 0, 'x')] });
    const sent = fake.arrCalls.length;
    const copy = new CoreRemoteApplier({ client: client(), store, packagePath: '/elsewhere/Copy.sasproject', log: () => undefined });
    await expect(copy.resume(IDS.project, ARRANGEMENT_ID)).resolves.toMatchObject({ kind: 'superseded' });
    const switched = new CoreRemoteApplier({ client: client(), store, packagePath: PACKAGE_PATH, stillOpen: () => false, log: () => undefined });
    await expect(switched.resume(IDS.project, ARRANGEMENT_ID)).resolves.toMatchObject({ kind: 'superseded' });
    expect(fake.arrCalls.length).toBe(sent);
  });

  it('r2 N5: an empty cloud batch id is refused', async () => {
    expect(() => remoteChunkBatchId('', 0, 0)).toThrow(RangeError);
    const { a } = applier();
    await expect(a.applyCloudBatch({ documentId: IDS.project, arrangementId: ARRANGEMENT_ID, cloudBatchId: '', cloudOrder: ord(''), ops: [labelOp(fake, 0, 'x')] })).resolves.toMatchObject({ kind: 'refused' });
  });

  it('a fresh documentId starts with nothing in flight (doc 12 §8.2)', () => {
    const store = new InFlightChunkStore(path.join(tmp, 'inflight.json'));
    const due = (documentId: string) => ({ v: 1 as const, kind: 'resyncDue' as const, documentId, arrangementId: 'a', packagePath: null, why: 'x', cloudBatchId: 'c', finished: [], cursor: null, savedAt: '' });
    store.put(due('old'));
    store.put(due('other'));
    // The session's hook (core-project-session.ts freshDocumentId) drops through the app's store.
    _setInFlightChunkStoreForTests(store);
    try {
      expect(dropInFlightForFreshDocumentId('old')).toBe(1);
    } finally {
      _setInFlightChunkStoreForTests(null);
    }
    expect(store.get('old', 'a')).toBeNull();
    expect(store.get('other', 'a')).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('set reverts (D13) and the Undo chain (obligation 7)', () => {
  async function threeRemoteRows(c: ArrangementDocClient): Promise<number[]> {
    const seqs: number[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await c.applyRemote(ARRANGEMENT_ID, [labelOp(fake, i, `Phone ${i}`)], { label: 'from your iPhone' });
      seqs.push(r.seqs[0] as number);
    }
    return seqs;
  }

  it('one edit when it fits; in parts, newest first, when the core says how many fit', async () => {
    const c = client();
    const seqs = await threeRemoteRows(c);
    fake.revertBound = 2;
    const r = await c.undoRemoteSet(ARRANGEMENT_ID, seqs);
    expect(r.ok).toBe(true);
    expect(r.reverted.sort()).toEqual([...seqs].sort());
    expect(r.revertSeqs).toHaveLength(2);
    const sent = fake.arrCalls.filter((x) => x.method === 'arrangement.undoRemoteBatch').map((x) => x.params.only ?? null);
    // r2 B2: every part is preceded by a probe over S \\ R as the core says it is.
    expect(sent).toEqual([[...seqs], [seqs[1], seqs[2]], [seqs[0]]]);
  });

  it('r2 B2: a quit between parts, then "Undo these N" again: the rest is reverted (never ALREADY_REVERTED)', async () => {
    const c = client();
    const seqs = await threeRemoteRows(c);
    fake.revertBound = 2;
    const real = fake.arrangementUndoRemoteBatch.bind(fake);
    let calls = 0;
    fake.arrangementUndoRemoteBatch = async (p) => {
      calls += 1;
      if (calls === 3) throw new Error('the app quit'); // probe, part 1, then the quit before part 2
      return real(p);
    };
    await expect(c.undoRemoteSet(ARRANGEMENT_ID, seqs)).rejects.toThrow('the app quit');
    fake.arrangementUndoRemoteBatch = real;
    expect(fake.reverted.size).toBe(2);
    noteArrangementSessionChanged();
    // The relaunch: a new nonce (a launch's ids are never reused).
    const relaunched = new ArrangementDocClient(() => fake, { batchIds: new BatchIdMinter('zzzzzzzzzzzzzzzzzzzz'), sleep: noSleep, log: () => undefined });
    const again = await relaunched.undoRemoteSet(ARRANGEMENT_ID, seqs);
    expect(again.ok).toBe(true);
    expect(again.reverted).toEqual([seqs[0]]);
    expect(fake.reverted.size).toBe(3);
  });

  it('r2 B2: a part whose reply is lost is re-sent exactly; its revert seq is kept for the Undo chain', async () => {
    const c = client();
    const seqs = await threeRemoteRows(c);
    fake.revertBound = 2;
    const real = fake.arrangementUndoRemoteBatch.bind(fake);
    let calls = 0;
    fake.arrangementUndoRemoteBatch = async (p) => {
      calls += 1;
      if (calls === 2) fake.arrCommitThenTimeout = true; // part 1 commits, its reply is lost
      return real(p);
    };
    const r = await c.undoRemoteSet(ARRANGEMENT_ID, seqs);
    expect(r.ok).toBe(true);
    expect(fake.reverted.size).toBe(3);
    expect(r.revertSeqs).toHaveLength(2);
    const replays = r.parts.filter((x) => x.replayed === true);
    expect(replays).toHaveLength(1);
    const chain = await c.undoRevertChain(ARRANGEMENT_ID, r.revertSeqs);
    expect(chain.results).toHaveLength(2);
  });

  it('r2 S7.9: keptRemote adds up over the parts', async () => {
    const c = client();
    const seqs = await threeRemoteRows(c);
    fake.revertBound = 2;
    fake.keptRemotePerRevert = 3;
    const r = await c.undoRemoteSet(ARRANGEMENT_ID, seqs);
    expect(r.keptRemote).toBe(6);
  });

  it('r2 S2: an own edit after the revert stops the chain (the guard, not the loop bound)', async () => {
    const c = client();
    const seqs = await threeRemoteRows(c);
    const r = await c.undoRemoteSet(ARRANGEMENT_ID, seqs);
    await c.applyOps(ARRANGEMENT_ID, [labelOp(fake, 1, 'After')], { source: 'edit', label: 'Mine' });
    const chain = await c.undoRevertChain(ARRANGEMENT_ID, r.revertSeqs);
    expect(chain.ok).toBe(true);
    expect(chain.results).toHaveLength(0);
    expect(fake.undoStack).toHaveLength(2);
  });

  it('r2 S2: an own edit queued while the chain runs is never the one undone', async () => {
    const c = client();
    const seqs = await threeRemoteRows(c);
    const r = await c.undoRemoteSet(ARRANGEMENT_ID, seqs);
    const chain = c.undoRevertChain(ARRANGEMENT_ID, r.revertSeqs);
    const edit = c.applyOps(ARRANGEMENT_ID, [labelOp(fake, 1, 'Queued')], { source: 'edit', label: 'Mine' });
    await Promise.all([chain, edit]);
    const mine = fake.rows.find((x) => x.label === 'Mine');
    expect(mine && fake.undoStack.includes(mine.seq)).toBe(true);
  });

  it('Undo of the revert chains arrangement.undo while undoTop.seq is a recorded part, never by label', async () => {
    const c = client();
    // An unrelated own edit below the revert stays.
    await c.applyOps(ARRANGEMENT_ID, [labelOp(fake, 0, 'Mine')], { source: 'edit', label: 'Undo changes from another device' });
    const seqs = await threeRemoteRows(c);
    fake.revertBound = 2;
    const r = await c.undoRemoteSet(ARRANGEMENT_ID, seqs);
    const chain = await c.undoRevertChain(ARRANGEMENT_ID, r.revertSeqs);
    expect(chain.ok).toBe(true);
    expect(chain.results).toHaveLength(2);
    expect(fake.undoStack).toHaveLength(1);
  });

  it('ALREADY_REVERTED is said in words', async () => {
    const c = client();
    const seqs = await threeRemoteRows(c);
    await c.undoRemoteSet(ARRANGEMENT_ID, seqs);
    const again = await c.undoRemoteSet(ARRANGEMENT_ID, seqs);
    expect(again.ok).toBe(false);
    expect(again.errorCode).toBe('ALREADY_REVERTED');
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('which arrangement, and the catalog', () => {
  it('S-516: reads the snapshot\'s list: one is the project\'s, none or several is said, a core listing none is unreadable', () => {
    _setCoreArrangementListingForTests(null);
    expect(coreArrangementIdsOf({ arrangements: listingWith(['b', 'a', 'a']) })).toEqual(['a', 'b']);
    expect(coreArrangementIdsOf({ arrangements: [] })).toEqual([]);
    expect(coreArrangementIdsOf({ arrangements: null })).toBeNull();
    expect(coreArrangementIdsOf({})).toBeNull();
    const project = activeCoreDocument()?.doc.project as never;
    expect(coreProjectArrangementId({ project, arrangements: listingWith(['a', 'b']) })).toEqual({ ok: false, absence: 'several' });
    expect(coreProjectArrangementId({ project, arrangements: [] })).toEqual({ ok: false, absence: 'none' });
    expect(coreProjectArrangementId({ project, arrangements: null })).toEqual({ ok: false, absence: 'unreadable' });
    expect(coreProjectArrangementId({ project, arrangements: listingWith([ARRANGEMENT_ID]) })).toEqual({ ok: true, arrangementId: ARRANGEMENT_ID });
    expect(coreProjectArrangementId(null)).toEqual({ ok: false, absence: 'no-project' });
  });

  it('the catalog: the core\'s scene rule; r2 B1: a track\'s panel is its owner (app.owner), never the bus generatorType', () => {
    const doc = activeCoreDocument()?.doc;
    if (!doc) throw new Error('no doc');
    const cat = coreSceneCatalog(doc.project);
    expect(cat.scenes.map((s) => [s.id, s.name, s.loopBars, s.meter])).toEqual([
      [IDS.verse, 'Verse', 4, '4/4'],
      [IDS.chorus, 'Chorus', 8, '3/4'],
      [IDS.transition, 'Verse to Chorus', 2, '4/4'],
    ]);
    expect(cat.tracks.find((t) => t.id === IDS.drums)?.panelId).toBe('sas-drum');
    expect(cat.tracks.find((t) => t.id === IDS.bass)?.panelId).toBe('sas-bass');
    expect(cat.tracks.find((t) => t.id === IDS.chorusPad)?.panelId).toBeNull();
  });

  it('readCoreArrangement: the core\'s document, the store\'s catalog, the song order', async () => {
    _setCoreArrangementClientForTests(async () => client());
    const r = await readCoreArrangement();
    if (!r.ok) throw new Error(r.error);
    expect(r.data.arrangementId).toBe(ARRANGEMENT_ID);
    expect(r.data.placements.map((p) => p.sceneId)).toEqual([IDS.verse, IDS.chorus, IDS.transition]);
  });
});

// ---------------------------------------------------------------------------------------------------------------

/** The core commits right after each side write (as its debounced commit would), so durability is heard at once. */
function autoCommitSideWrites(): void {
  const prev = fake.coreAppDataCall.bind(fake);
  fake.coreAppDataCall = async (method, params) => {
    const r = await prev(method, params);
    if (method === 'pluginData.put' && r.ok) setImmediate(() => fake.commit());
    return r;
  };
}

describe('the lyrics tools on core projects', () => {
  beforeEach(() => {
    _setCoreArrangementClientForTests(async () => client());
    autoCommitSideWrites();
  });

  it('lyrics_get reads the side file in song order; lyrics_set_section writes it with ifSha', async () => {
    const empty = await CORE_LYRICS_TOOL_HANDLERS.lyrics_get({});
    expect(empty.success).toBe(true);
    expect((empty.changes as { sections: unknown[] }).sections).toHaveLength(3);
    const inst = fake.instanceIds();
    const doc = (await readCoreArrangement());
    if (!doc.ok) throw new Error('no arrangement');
    const first = doc.data.placements[0].instanceId;
    const res = await CORE_LYRICS_TOOL_HANDLERS.lyrics_set_section({ instanceId: first, lines: 'one\ntwo' });
    expect(res.success).toBe(true);
    expect(inst.length).toBeGreaterThan(0);
    const put = fake.calls.filter((x) => x.method === 'pluginData.put');
    expect(put).toHaveLength(1);
    expect(put[0].params).toMatchObject({ pluginId: 'sas:lyrics', scopeId: ARRANGEMENT_ID, key: 'song', ifSha: null });
    const back = await readCoreSongLyrics(ARRANGEMENT_ID);
    expect(back.ok && back.data.doc?.sections[first]?.lines).toEqual(['one', 'two']);
    const same = await CORE_LYRICS_TOOL_HANDLERS.lyrics_set_section({ instanceId: first, lines: ['one', 'two'] });
    expect(same.error).toBe('no_change');
  });

  it('the page has its answer at once, an agent when the words are saved', async () => {
    fake.commit = () => undefined as never; // the project's next save is seconds away
    const from = (surface: 'ui' | 'mcp', description: string): Promise<unknown> =>
      runInExecuteContext({ provenance: 'user', actor: { ...LOCAL_OWNER_ACTOR, surface }, intentId: 'i' }, () => CORE_LYRICS_TOOL_HANDLERS.lyrics_set_description({ description }));
    const soon = (answer: Promise<unknown>): Promise<unknown> => Promise.race([answer, new Promise((done) => setTimeout(() => done('waits'), 300))]);
    expect(await soon(from('ui', 'about rain'))).toMatchObject({ success: true });
    const back = await readCoreSongLyrics(ARRANGEMENT_ID);
    expect(back.ok && back.data.doc?.description).toBe('about rain');
    expect(await soon(from('mcp', 'about snow'))).toBe('waits');
  });

  it('a concurrent writer (SIDE_CONFLICT) is re-read and re-planned, never overwritten', async () => {
    const doc = await readCoreArrangement();
    if (!doc.ok) throw new Error('no arrangement');
    const [a, b] = doc.data.placements.map((p) => p.instanceId);
    await CORE_LYRICS_TOOL_HANDLERS.lyrics_set_section({ instanceId: a, lines: ['mine'] });
    // Another writer lands between the tool's read and its write.
    const prev = fake.coreAppDataCall.bind(fake);
    let once = true;
    fake.coreAppDataCall = async (method, params) => {
      if (method === 'pluginData.put' && once) {
        once = false;
        const cur = await readCoreSongLyrics(ARRANGEMENT_ID);
        if (!cur.ok || !cur.data.doc) throw new Error('no doc');
        const theirs: SongLyrics = { ...cur.data.doc, description: 'theirs' };
        await writeCoreSongLyrics(ARRANGEMENT_ID, theirs, cur.data.sha);
      }
      return prev(method, params);
    };
    const r = await CORE_LYRICS_TOOL_HANDLERS.lyrics_set_section({ instanceId: b, lines: ['also mine'] });
    expect(r.success).toBe(true);
    const back = await readCoreSongLyrics(ARRANGEMENT_ID);
    expect(back.ok && back.data.doc?.description).toBe('theirs');
    expect(back.ok && back.data.doc?.sections[b]?.lines).toEqual(['also mine']);
  });

  it('a plugin writer may claim only its own tracks (app.owner) and is refused not-owned otherwise', () => {
    const owners: Record<string, string | null> = { t1: 'sas-synthv', t2: 'sas-other' };
    const ownerOf = (id: string): string | null | undefined => owners[id];
    expect(lyricsOwnershipFailure('sas-synthv', null, 'i1', { voiceTrackDbId: 't1' }, ownerOf)).toBeNull();
    expect(lyricsOwnershipFailure('sas-synthv', null, 'i1', { voiceTrackDbId: 't2' }, ownerOf)?.reason).toBe('not-owned');
    const doc = { sections: { i1: { voiceTrackDbId: 't2' } } } as unknown as SongLyrics;
    expect(lyricsOwnershipFailure('sas-synthv', doc, 'i1', { lines: ['x'] }, ownerOf)?.reason).toBe('not-owned');
  });

  it('r2 S6: a project switch between the read and the write writes nothing (PROJECT_CHANGED_WHILE_WAITING)', async () => {
    const st = await readCoreArrangement();
    if (!st.ok) throw new Error('no arrangement');
    const real = fake.coreAppDataCall.bind(fake);
    fake.coreAppDataCall = async (method, params) => {
      const r = await real(method, params);
      if (method === 'pluginData.get') setCurrentCoreProject({ ...(getCurrentCoreProject() as CoreProjectState), id: 'core:/Other.sasproject' });
      return r;
    };
    const r = await CORE_LYRICS_TOOL_HANDLERS.lyrics_set_section({ instanceId: st.data.placements[0].instanceId, lines: ['x'] });
    expect(r.success).toBe(false);
    expect(fake.calls.filter((x) => x.method === 'pluginData.put')).toHaveLength(0);
  });

  it('r2 S6: the arrangement gone before the write writes nothing', async () => {
    const st = await readCoreArrangement();
    if (!st.ok) throw new Error('no arrangement');
    const real = fake.coreAppDataCall.bind(fake);
    fake.coreAppDataCall = async (method, params) => {
      const r = await real(method, params);
      if (method === 'pluginData.get') _setCoreArrangementListingForTests(() => listingWith([]));
      return r;
    };
    const r = await CORE_LYRICS_TOOL_HANDLERS.lyrics_set_description({ description: 'about' });
    expect(r.error).toBe('no-arrangement');
    expect(fake.calls.filter((x) => x.method === 'pluginData.put')).toHaveLength(0);
  });

  it('no arrangement: the tools say so in the absence\'s words', async () => {
    _setCoreArrangementListingForTests(() => listingWith([]));
    const r = await CORE_LYRICS_TOOL_HANDLERS.lyrics_get({});
    expect(r.success).toBe(false);
    expect(r.error).toBe('no-arrangement');
    expect(r.message).toMatch(/no arrangement yet: arrangement_start makes one/);
  });

  it('the plugin writer path runs the ownership check (writer context)', async () => {
    const doc = await readCoreArrangement();
    if (!doc.ok) throw new Error('no arrangement');
    const r = await runAsSongLyricsPluginWriter({ pluginId: 'sas-synthv', projectId: PROJECT_REF_ID }, () =>
      CORE_LYRICS_TOOL_HANDLERS.lyrics_set_section({ instanceId: doc.data.placements[0].instanceId, patch: { voiceTrackDbId: IDS.bass } })
    );
    expect(r.error).toBe('not-owned');
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('the host on core projects (S7 ports)', () => {
  const call = (pluginId: string): CoreHostCall => ({ pluginId, activeSceneId: IDS.verse, projectRef: PROJECT_REF_ID });

  beforeEach(() => {
    _setCoreArrangementClientForTests(async () => client());
  });

  it('getArrangementOutline: sections in play order with bars and occurrences; null without an arrangement', async () => {
    const o = (await CORE_HOST_HANDLERS.getArrangementOutline(call('sas-bass'), [])) as { sections: Array<{ sceneId: string; startBar: number; bars: number }> };
    expect(o.sections.map((s) => [s.sceneId, s.startBar, s.bars])).toEqual([
      [IDS.verse, 1, 4],
      [IDS.chorus, 5, 8],
      [IDS.transition, 13, 2],
    ]);
    _setCoreArrangementListingForTests(() => listingWith([]));
    await expect(CORE_HOST_HANDLERS.getArrangementOutline(call('sas-bass'), [])).resolves.toBeNull();
  });

  it('r2 B1: getPanelBusState is the bus the panel\'s OWN tracks route to (two midi buses told apart); ambiguous refuses', async () => {
    await expect(CORE_HOST_HANDLERS.getPanelBusState(call('sas-drum'), [IDS.verse])).resolves.toEqual({ engaged: true, volume: 0, muted: false, soloed: false, fx: [] });
    await expect(CORE_HOST_HANDLERS.getPanelBusState(call('sas-bass'), [IDS.verse])).resolves.toEqual({ engaged: true, volume: -3, muted: true, soloed: false, fx: [] });
    await expect(CORE_HOST_HANDLERS.getPanelBusState(call('sas-drum'), [IDS.chorus])).resolves.toMatchObject({ engaged: false });
    await expect(CORE_HOST_HANDLERS.getPanelBusState(call('midi'), [IDS.verse])).resolves.toMatchObject({ engaged: false });
    await expect(CORE_HOST_HANDLERS.getPanelBusState(call('sas-synth'), [IDS.verse])).rejects.toMatchObject({ details: { reason: 'PANEL_BUS_AMBIGUOUS' } });
    expect(fake.submits()).toHaveLength(0);
  });

  it('r2 S7.8: getPanelBusLevels reads the owned bus\'s meter from the core; no bus reads silence', async () => {
    const asked: string[] = [];
    _setCoreMeterEngineForTests(async () => ({
      getAllTrackLevels: async () => ({ ok: true, data: { tracks: [] } }),
      getPanelBusLevels: async (id: string) => {
        asked.push(id);
        return { ok: true, data: { leftDb: -12, rightDb: -14, clipped: false } };
      },
    }));
    try {
      await expect(CORE_HOST_HANDLERS.getPanelBusLevels(call('sas-bass'), [IDS.verse])).resolves.toEqual({ leftDb: -12, rightDb: -14, clipped: false });
      expect(asked).toEqual([BASS_BUS]);
      await expect(CORE_HOST_HANDLERS.getPanelBusLevels(call('sas-drum'), [IDS.chorus])).resolves.toEqual({ leftDb: SILENT_DB, rightDb: SILENT_DB, clipped: false });
      expect(asked).toHaveLength(1);
    } finally {
      _setCoreMeterEngineForTests(null);
    }
  });

  it('r2 S7.8: the mixin\'s readBoundSongLyrics reads the core side file for the open core project, null for another', async () => {
    autoCommitSideWrites();
    const st = await readCoreArrangement();
    if (!st.ok) throw new Error('no arrangement');
    await CORE_LYRICS_TOOL_HANDLERS.lyrics_set_section({ instanceId: st.data.placements[0].instanceId, lines: ['hi'] });
    const doc = await readBoundSongLyrics(PROJECT_REF_ID);
    expect(doc?.sections[st.data.placements[0].instanceId]?.lines).toEqual(['hi']);
    await expect(readBoundSongLyrics('core:/other.sasproject')).resolves.toBeNull();
  });

  it('getSongLyrics reads the side file (null before any write)', async () => {
    await expect(CORE_HOST_HANDLERS.getSongLyrics(call('sas-synthv'), [])).resolves.toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('after a core open: resume, then the D28 lyric reconcile', () => {
  function deps(over: Partial<CoreArrangementSessionDeps> = {}): CoreArrangementSessionDeps & { emitted: string[][]; written: unknown[] } {
    const emitted: string[][] = [];
    const written: unknown[] = [];
    return {
      emitted,
      written,
      read: readCoreArrangement,
      resumeInFlight: async () => ({ kind: 'applied' }),
      readLyrics: readCoreSongLyrics,
      writeLyrics: async (id, doc, sha) => {
        written.push(doc);
        return writeCoreSongLyrics(id, doc, sha);
      },
      emitLyricsChanged: (_p, _a, ids) => emitted.push(ids),
      stillOpen: () => true,
      now: () => 1_000,
      warn: () => undefined,
      ...over,
    };
  }

  beforeEach(() => {
    _setCoreArrangementClientForTests(async () => client());
    autoCommitSideWrites();
  });

  it('a section whose placement went away (an undo the side file did not follow) is reconciled and said', async () => {
    const st = await readCoreArrangement();
    if (!st.ok) throw new Error('no arrangement');
    const placed = st.data.placements[0].instanceId;
    await CORE_LYRICS_TOOL_HANDLERS.lyrics_set_section({ instanceId: placed, lines: ['kept'] });
    const cur = await readCoreSongLyrics(ARRANGEMENT_ID);
    if (!cur.ok || !cur.data.doc) throw new Error('no lyrics');
    const withOrphan: SongLyrics = { ...cur.data.doc, sections: { ...cur.data.doc.sections, 'gone-instance': { ...cur.data.doc.sections[placed], lines: ['orphan'] } } };
    await writeCoreSongLyrics(ARRANGEMENT_ID, withOrphan, cur.data.sha);
    const d = deps();
    const out = await afterCoreArrangementOpen(OPEN_STATE, d);
    expect(out).toEqual({ kind: 'done', resumed: 'applied', lyrics: 'reconciled' });
    expect(d.emitted).toHaveLength(1);
    expect(d.emitted[0]).toContain('gone-instance');
    const back = await readCoreSongLyrics(ARRANGEMENT_ID);
    expect(back.ok && back.data.doc?.sections['gone-instance']).toBeUndefined();
    expect(back.ok && back.data.doc?.spare.map((v) => v.from)).toEqual(['gone-instance']);
    // Already reconciled: the next open writes nothing.
    await expect(afterCoreArrangementOpen(OPEN_STATE, deps())).resolves.toMatchObject({ lyrics: 'unchanged' });
  });

  it('no lyrics document: nothing is written; no arrangement: nothing runs', async () => {
    const d = deps();
    await expect(afterCoreArrangementOpen(OPEN_STATE, d)).resolves.toEqual({ kind: 'done', resumed: 'applied', lyrics: 'none' });
    expect(d.written).toHaveLength(0);
    _setCoreArrangementListingForTests(() => listingWith([]));
    await expect(afterCoreArrangementOpen(OPEN_STATE, deps())).resolves.toEqual({ kind: 'no-arrangement', absence: 'none' });
  });

  it('r2 S7.7: a switch after the reconcile was planned (before its write) writes nothing', async () => {
    const st = await readCoreArrangement();
    if (!st.ok) throw new Error('no arrangement');
    await CORE_LYRICS_TOOL_HANDLERS.lyrics_set_section({ instanceId: st.data.placements[0].instanceId, lines: ['kept'] });
    const cur = await readCoreSongLyrics(ARRANGEMENT_ID);
    if (!cur.ok || !cur.data.doc) throw new Error('no lyrics');
    await writeCoreSongLyrics(ARRANGEMENT_ID, { ...cur.data.doc, sections: { ...cur.data.doc.sections, gone: { ...cur.data.doc.sections[st.data.placements[0].instanceId], lines: ['o'] } } }, cur.data.sha);
    let checks = 0;
    const d = deps({ stillOpen: () => ++checks < 3 });
    await expect(afterCoreArrangementOpen(OPEN_STATE, d)).resolves.toEqual({ kind: 'superseded' });
    expect(d.written).toHaveLength(0);
  });

  it('r2 S5/N10: no resume unless the identity is settled; a read-only open does nothing', async () => {
    const resumed: string[] = [];
    const d = deps({ resumeInFlight: async () => { resumed.push('x'); return { kind: 'applied' }; } });
    await afterCoreArrangementOpen({ ...OPEN_STATE, identity: { state: 'unverified' } as never }, d);
    expect(resumed).toHaveLength(0);
    await afterCoreArrangementOpen(OPEN_STATE, d);
    expect(resumed).toHaveLength(1);
    await expect(afterCoreArrangementOpen({ ...OPEN_STATE, readOnly: true }, d)).resolves.toEqual({ kind: 'read-only' });
    expect(resumed).toHaveLength(1);
  });

  it('a project switched meanwhile is never written', async () => {
    const d = deps({ stillOpen: () => false });
    await expect(afterCoreArrangementOpen(OPEN_STATE, d)).resolves.toEqual({ kind: 'superseded' });
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('intent batch identity (track B, doc 12 §8.4; not wired until track B merges)', () => {
  it('persists firstBaseSeq and firstBaseEpoch together and re-sends both unchanged', () => {
    const id = intentBatchIdentity(`${NONCE}:7`, { seq: 41, openEpoch: '0123456789abcdef' });
    expect(id).toEqual({ batchId: `${NONCE}:7`, firstBaseSeq: 41, firstBaseEpoch: '0123456789abcdef' });
    expect(intentBatchParams(id!)).toEqual(id);
    expect(intentBatchIdentity('x:1', { seq: 41, openEpoch: 12345 })).toBeNull();
  });

  it('resolves: replay/commit done; EXPIRED (reopened) / REUSED / -32602 resync; IN_FLIGHT / SEQ_CONFLICT re-send', () => {
    expect(resolveIntentBatchReply({ ok: true })).toBe('done');
    for (const c of ['BATCH_ID_EXPIRED', 'BATCH_ID_REUSED', 'INVALID_PARAMS']) expect(resolveIntentBatchReply({ ok: false, errorCode: c })).toBe('resync');
    for (const c of ['BATCH_IN_FLIGHT', 'SEQ_CONFLICT', 'RPC_TIMEOUT']) expect(resolveIntentBatchReply({ ok: false, errorCode: c })).toBe('resend');
  });

  it('an arrangement step with an epoch is refused before it is sent', () => {
    expect(() => assertNoEpochOnArrangementStep({ batchId: 'a:1', firstBaseEpoch: '0123456789abcdef' })).toThrow();
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('r2: the production callers on core projects (arrangement_undo / arrangement_redo)', () => {
  let c: ArrangementDocClient;
  beforeEach(() => {
    c = client();
    _setCoreArrangementClientForTests(async () => c);
  });

  it('undo and redo an own edit with batch ids; nothing to undo says so', async () => {
    await c.applyOps(ARRANGEMENT_ID, [labelOp(fake, 0, 'Intro')], { source: 'edit', label: 'Label' });
    const u = await CORE_ARRANGEMENT_TOOL_HANDLERS.arrangement_undo({});
    expect(u.success).toBe(true);
    const r = await CORE_ARRANGEMENT_TOOL_HANDLERS.arrangement_redo({});
    expect(r.success).toBe(true);
    const steps = fake.arrCalls.filter((x) => x.method === 'arrangement.undo' || x.method === 'arrangement.redo');
    expect(steps.every((x) => typeof x.params.batchId === 'string' && typeof x.params.baseSeq === 'number')).toBe(true);
    fake.undoStack.length = 0;
    const none = await CORE_ARRANGEMENT_TOOL_HANDLERS.arrangement_undo({});
    expect(none.error).toBe('no_change');
  });

  it('a lost reply is re-sent exactly: replayed, undone once', async () => {
    await c.applyOps(ARRANGEMENT_ID, [labelOp(fake, 0, 'Intro')], { source: 'edit', label: 'Label' });
    fake.arrCommitThenTimeout = true;
    const u = await CORE_ARRANGEMENT_TOOL_HANDLERS.arrangement_undo({});
    expect(u.success).toBe(true);
    expect(u.changes).toMatchObject({ replayed: true });
    expect(fake.rows.filter((x) => x.source === 'undo')).toHaveLength(1);
  });

  it('fromOtherDevice reverts the latest remote batch as a new edit', async () => {
    await c.applyRemote(ARRANGEMENT_ID, [labelOp(fake, 0, 'Phone')], { label: 'from your iPhone' });
    const r = await CORE_ARRANGEMENT_TOOL_HANDLERS.arrangement_undo({ fromOtherDevice: true });
    expect(r.success).toBe(true);
    expect(fake.rows.at(-1)?.label).toBe('Undo from your iPhone');
  });

  it('no arrangement: refused in words; nothing sent', async () => {
    _setCoreArrangementListingForTests(() => listingWith([]));
    const r = await CORE_ARRANGEMENT_TOOL_HANDLERS.arrangement_undo({});
    expect(r.error).toBe('no_arrangement');
    expect(fake.arrCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('r3 delta (the re-read of r2)', () => {
  function applier(extra: Partial<ConstructorParameters<typeof CoreRemoteApplier>[0]> = {}): { a: CoreRemoteApplier; store: InFlightChunkStore } {
    const store = new InFlightChunkStore(path.join(tmp, 'inflight.json'));
    return { a: new CoreRemoteApplier({ client: client(), store, packagePath: PACKAGE_PATH, log: () => undefined, ...extra }), store };
  }

  it('R2-S1: a Finder move (identity ok at the new path) re-homes the record and resumes it', async () => {
    const { a } = applier();
    fake.arrCommitThenTimeout = true;
    await a.applyCloudBatch({ documentId: IDS.project, arrangementId: ARRANGEMENT_ID, cloudBatchId: 'mv', cloudOrder: 1, ops: [labelOp(fake, 0, 'x')] });
    const moved = '/Users/someone/Desktop/Song.sasproject';
    const store = new InFlightChunkStore(path.join(tmp, 'inflight.json'));
    const unsettled = new CoreRemoteApplier({ client: client(), store, packagePath: moved, log: () => undefined });
    await expect(unsettled.resume(IDS.project, ARRANGEMENT_ID)).resolves.toMatchObject({ kind: 'superseded' });
    const settled = new CoreRemoteApplier({ client: client(), store, packagePath: moved, identityOk: true, log: () => undefined });
    await expect(settled.resume(IDS.project, ARRANGEMENT_ID)).resolves.toMatchObject({ kind: 'applied', chunks: 1, replayed: 1 });
    expect(store.get(IDS.project, ARRANGEMENT_ID)).toMatchObject({ packagePath: moved, done: true });
  });

  it('R2-S2: a batch at or below the cursor is never sent again, even after it left the 64-id window', async () => {
    const { a, store } = applier();
    await a.applyCloudBatch({ documentId: IDS.project, arrangementId: ARRANGEMENT_ID, cloudBatchId: 'b3', cloudOrder: 3, ops: [labelOp(fake, 0, 'x')] });
    // 64 later batches push b3 out of `finished`.
    for (let i = 0; i < 64; i++) await a.applyCloudBatch({ documentId: IDS.project, arrangementId: ARRANGEMENT_ID, cloudBatchId: `l${i}`, cloudOrder: 10 + i, ops: [] });
    const rec = store.get(IDS.project, ARRANGEMENT_ID);
    expect(rec && !isResyncDue(rec) && rec.finished.includes('b3')).toBe(false);
    expect(rec).toMatchObject({ cursor: 73 });
    const sent = fake.arrCalls.filter((x) => x.method === 'arrangement.applyOps').length;
    await expect(a.applyCloudBatch({ documentId: IDS.project, arrangementId: ARRANGEMENT_ID, cloudBatchId: 'b3', cloudOrder: 3, ops: [labelOp(fake, 0, 'x')] })).resolves.toMatchObject({ alreadyApplied: true });
    expect(fake.arrCalls.filter((x) => x.method === 'arrangement.applyOps').length).toBe(sent);
    await expect(a.applyCloudBatch({ documentId: IDS.project, arrangementId: ARRANGEMENT_ID, cloudBatchId: 'b74', cloudOrder: 74, ops: [labelOp(fake, 1, 'y')] })).resolves.toMatchObject({ kind: 'applied', chunks: 1 });
  });

  it('R2-S2: a resync moves the cursor to the fetched document\'s version', async () => {
    const cloudDoc = JSON.parse(JSON.stringify(fake.arrDoc));
    const c = client();
    const store = new InFlightChunkStore(path.join(tmp, 'inflight.json'));
    const a = new CoreRemoteApplier({
      client: c,
      store,
      packagePath: PACKAGE_PATH,
      log: () => undefined,
      fetchCloudDoc: async () => ({ doc: cloudDoc, cursor: 40 }),
      sendResync: async (arr, ops, label) => {
        const r = await c.applyRemote(arr, ops, { label });
        return { ok: r.ok, applied: r.applied.length };
      },
    });
    fake.arrFailNext = { method: 'arrangement.applyOps', errorCode: 'BATCH_ID_EXPIRED', error: 'expired' };
    await expect(a.applyCloudBatch({ documentId: IDS.project, arrangementId: ARRANGEMENT_ID, cloudBatchId: 'r1', cloudOrder: 5, ops: [labelOp(fake, 0, 'x')] })).resolves.toMatchObject({ kind: 'resynced' });
    expect(store.get(IDS.project, ARRANGEMENT_ID)).toMatchObject({ cursor: 40 });
    await expect(a.applyCloudBatch({ documentId: IDS.project, arrangementId: ARRANGEMENT_ID, cloudBatchId: 'r2', cloudOrder: 30, ops: [labelOp(fake, 0, 'z')] })).resolves.toMatchObject({ alreadyApplied: true });
  });

  it('R2-S3: a project switch between the lost reply and the re-send: not re-sent, write_fate_unknown', async () => {
    const c = client();
    _setCoreArrangementClientForTests(async () => c);
    await c.applyOps(ARRANGEMENT_ID, [labelOp(fake, 0, 'Intro')], { source: 'edit', label: 'L' });
    fake.arrCommitThenTimeout = true;
    const realGet = fake.arrangementGetDoc.bind(fake);
    fake.arrangementGetDoc = async (id) => {
      setCurrentCoreProject({ ...(getCurrentCoreProject() as CoreProjectState), id: 'core:/Copy.sasproject' });
      return realGet(id);
    };
    const r = await CORE_ARRANGEMENT_TOOL_HANDLERS.arrangement_undo({});
    expect(r.error).toBe('write_fate_unknown');
    expect(fake.arrCalls.filter((x) => x.method === 'arrangement.undo')).toHaveLength(1);
  });

  it('R2-N5: a successful resync clears the unreadable marker; a failed set-aside never overwrites the evidence', async () => {
    const file = path.join(tmp, 'inflight.json');
    fs.writeFileSync(file, '{lost');
    const store = new InFlightChunkStore(file, () => undefined);
    expect(store.get('d', 'a')).toMatchObject({ kind: 'resyncDue' });
    const c = client();
    const a = new CoreRemoteApplier({
      client: c,
      store,
      packagePath: PACKAGE_PATH,
      log: () => undefined,
      fetchCloudDoc: async () => ({ doc: JSON.parse(JSON.stringify(fake.arrDoc)), cursor: 1 }),
      sendResync: async () => ({ ok: true, applied: 0 }),
    });
    await expect(a.resume(IDS.project, ARRANGEMENT_ID)).resolves.toMatchObject({ kind: 'resynced' });
    expect(store.get('d', 'a')).toBeNull();
    // A store whose directory refuses the rename: the bad file stays as it was and the store refuses to run. Windows
    // has no such bit on a folder.
    if (process.platform === 'win32') return;
    const dir = path.join(tmp, 'ro');
    fs.mkdirSync(dir);
    const bad = path.join(dir, 'inflight.json');
    fs.writeFileSync(bad, '{lost again');
    fs.chmodSync(dir, 0o555);
    try {
      expect(() => new InFlightChunkStore(bad, () => undefined).get('d', 'a')).toThrow(/could not be set aside/);
      expect(fs.readFileSync(bad, 'utf8')).toBe('{lost again');
    } finally {
      fs.chmodSync(dir, 0o755);
    }
  });

  it('R2-N1: a /only refusal (an ambiguous member) is said in words', async () => {
    const c = client();
    const r1 = await c.applyRemote(ARRANGEMENT_ID, [labelOp(fake, 0, 'a')], { label: 'x' });
    fake.arrFailNext = { method: 'arrangement.undoRemoteBatch', errorCode: 'INVALID_PARAMS', error: 'Invalid params', details: { pointer: '/only', why: 'revert the newest members first' } };
    const r = await c.undoRemoteSet(ARRANGEMENT_ID, r1.seqs);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/undone another way/);
  });

  it('R2-N2: a probe whose exact re-send comes back as the bound is narrowed in the same call', async () => {
    const c = client();
    const seqs: number[] = [];
    for (let i = 0; i < 3; i++) seqs.push((await c.applyRemote(ARRANGEMENT_ID, [labelOp(fake, i, `p${i}`)], { label: 'x' })).seqs[0] as number);
    fake.revertBound = 2;
    fake.arrFailNext = { method: 'arrangement.undoRemoteBatch', errorCode: 'RPC_TIMEOUT', error: 'timed out' };
    const r = await c.undoRemoteSet(ARRANGEMENT_ID, seqs);
    expect(r.ok).toBe(true);
    expect(fake.reverted.size).toBe(3);
  });
});
