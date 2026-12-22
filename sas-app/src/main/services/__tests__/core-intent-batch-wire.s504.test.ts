/**
 * S-504 (S-486 track B, ADR 0006 D31; doc 12 §8.4; obligation 8; r2 after mgmt's red team and rulings B1-B2, S1-S7):
 * the app's core writes run in one ordered lane per document; multi-intent batches carry a batch id, are persisted
 * before they are sent, are re-sent exactly until they resolve, and resolve by a re-read when the core cannot say
 * their fate. Driven over the track-B fake core (core-s504-fake-core.ts); the in-flight store is a temp file; nothing
 * touches the user's data or a live engine.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { BatchIdMinter, _setLaunchBatchIdMinterForTests } from '../../../audio-engine/arrangement-batch-ids';
import { coreFailureResult } from '../../tools/lib/core-tool-result';
import { peekCoreDocumentStore } from '../core-document-runtime';
import type { CoreDocumentStore } from '../core-document-store';
import { classifyIntentBatchReply } from '../core-intent-batch';
import {
  BATCH_CONFIRMING,
  BATCH_OUTCOME_UNKNOWN,
  CONFIRMING_MESSAGE,
  CONFIRMING_OWN_MESSAGE,
  EARLIER_CHANGE_LANDED,
  EARLIER_CHANGE_LANDED_MESSAGE,
  PROJECT_CHANGED_WHILE_WAITING,
  IntentInFlightStore,
  MAX_FAILED_CALLS,
  RESEND_MAX_TRIES,
  resumeIntentBatches,
  submitIntentBatch,
  _resetIntentBatchLanesForTests,
  _setIntentBatchDepsForTests,
  _setIntentInFlightStoreForTests,
  type IntentBatchDeps,
} from '../core-intent-inflight';
import { buildIntentBatchRequest, coreWriteFailure, type CoreIntent, type CoreWriteFailure } from '../core-intents';
import { setCurrentCoreProject } from '../core-project-state';
import { stepCore, submitCoreIntents } from '../core-write-context';
import { FakeCoreS504 } from './fixtures/core-s504-fake-core';
import { FakeCoreS7 } from './fixtures/core-s7-fake-core';
import { coreState } from './fixtures/core-s4-fake-core';
import { installFakeCoreS6, uninstallFakeCoreS6 } from './fixtures/core-s6-fake-core';
import { IDS, PACKAGE_PATH } from './fixtures/core-s3-transcripts';

type Json = Record<string, unknown>;

const NONCE = 'abcdefghijklmnopqrst';
const MIB = 1024 * 1024;
const EPOCH0 = '0123456789abcdef';

const RENAMES: CoreIntent[] = [
  { command: 'track.rename', params: { trackId: IDS.bass, name: 'Bass 2' } },
  { command: 'track.rename', params: { trackId: IDS.lead, name: 'Lead 2' } },
];
const OTHER: CoreIntent[] = [
  { command: 'track.rename', params: { trackId: IDS.drums, name: 'Kit' } },
  { command: 'track.rename', params: { trackId: IDS.lead2, name: 'Lead 3' } },
];

let dir: string;
let file: string;
let store: IntentInFlightStore;
let fake: FakeCoreS504;
let clock: number;
const warnings: string[] = [];
const notices: string[] = [];

/** The deps every call of the app uses here: fast sleeps, a fixed clock, captured warnings and notices. */
function setDeps(over: Partial<IntentBatchDeps> = {}): void {
  _setIntentBatchDepsForTests({
    sleep: async (): Promise<void> => undefined,
    now: (): number => clock,
    warn: (m: string): void => void warnings.push(m),
    notice: (m: string): void => void notices.push(m),
    ...over,
  });
}

/** A launch: a fresh store over the same file (its cache empty) and a fresh nonce. */
function relaunch(nonce: string): void {
  store = new IntentInFlightStore(file, (m) => warnings.push(m), (m) => warnings.push(`LOUD ${m}`));
  _setIntentInFlightStoreForTests(store);
  _setLaunchBatchIdMinterForTests(new BatchIdMinter(nonce));
  _resetIntentBatchLanesForTests();
}

function records(): ReturnType<IntentInFlightStore['list']> {
  return new IntentInFlightStore(file).list(IDS.project);
}

function doc(): CoreDocumentStore {
  const d = peekCoreDocumentStore();
  if (!d) throw new Error('no store');
  return d;
}

/** Another writer's edit, landing without an event the app sees (the store does not learn it). */
function silentEdit(name: string): void {
  fake.publishEvents = false;
  void fake.coreIntentSubmit({ command: 'track.rename', params: { trackId: IDS.chorusPad, name }, actor: 'cli' });
  fake.publishEvents = true;
}

/** Leave one record pending: the first call gives up at once (a zero budget). */
async function leavePending(prepare: () => void): Promise<CoreWriteFailure> {
  prepare();
  setDeps({ budgetMs: 0 });
  const r = await submitCoreIntents(RENAMES);
  setDeps();
  expect(r.ok).toBe(false);
  return r as CoreWriteFailure;
}

function reinstall(): void {
  uninstallFakeCoreS6();
  installFakeCoreS6(fake);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 's504-'));
  file = path.join(dir, 'core-intent-inflight.json');
  warnings.length = 0;
  notices.length = 0;
  clock = Date.parse('2026-11-06T12:00:00Z');
  relaunch(NONCE);
  setDeps();
  fake = new FakeCoreS504();
  installFakeCoreS6(fake);
});

afterEach(() => {
  uninstallFakeCoreS6();
  _setIntentInFlightStoreForTests(null);
  _setIntentBatchDepsForTests(null);
  _setLaunchBatchIdMinterForTests(null);
  _resetIntentBatchLanesForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('S-504 the read model learns openEpoch with every seq', () => {
  it('holds the snapshot epoch and the highest seq of that open (basePoint)', async () => {
    expect(doc().getDocument()?.openEpoch).toBe(EPOCH0);
    expect(doc().basePoint()).toEqual({ seq: 3, openEpoch: EPOCH0 });
    const r = await submitCoreIntents([RENAMES[0] as CoreIntent]);
    expect(r.ok && r.data.openEpoch).toBe(EPOCH0);
    expect(doc().basePoint()).toEqual({ seq: 4, openEpoch: EPOCH0 });
  });

  it('an event of a newer open re-reads the document as a new one', async () => {
    fake.reopen();
    expect((await submitCoreIntents([RENAMES[0] as CoreIntent])).ok).toBe(true);
    await doc().whenIdle();
    expect(doc().getOpenEpoch()).toBe(fake.openEpoch);
    expect(doc().basePoint()).toEqual({ seq: fake.seq, openEpoch: fake.openEpoch });
  });

  it('r2 S5: a stale event or reply of an EARLIER open is ignored, never flips the held open back', async () => {
    fake.reopen();
    await submitCoreIntents([RENAMES[0] as CoreIntent]);
    await doc().whenIdle();
    const resync = jest.spyOn(doc(), 'resync');
    doc().handleEvent('intentApplied', { seq: 99, actor: 'app', command: 'track.rename', scope: [], openEpoch: EPOCH0 });
    doc().noteReply(120, EPOCH0);
    expect(doc().getOpenEpoch()).toBe(fake.openEpoch);
    expect(doc().basePoint()).toEqual({ seq: fake.seq, openEpoch: fake.openEpoch });
    expect(resync).not.toHaveBeenCalled();
  });

  it('r2 S7: a snapshot of a newer open with a LOWER seq (a kill -9 lost lines) is swapped in, not refused as older', async () => {
    await submitCoreIntents([RENAMES[0] as CoreIntent]);
    expect(doc().getDocument()?.seq).toBe(4);
    fake.reopen({ lostLines: 1 });
    await doc().resync();
    expect(doc().getDocument()?.seq).toBe(3);
    expect(doc().basePoint()).toEqual({ seq: 3, openEpoch: fake.openEpoch });
  });

  it('a core that sends no epoch has no base point', () => {
    uninstallFakeCoreS6();
    installFakeCoreS6(new FakeCoreS7());
    expect(doc().getDocument()?.openEpoch).toBeNull();
    expect(doc().basePoint()).toBeNull();
  });
});

describe('S-504 a multi-intent batch carries a batch id, persisted before it is sent', () => {
  it('without an epoch (a core before track B) the request is byte-identical and no file is touched', async () => {
    uninstallFakeCoreS6();
    const old = new FakeCoreS7();
    installFakeCoreS6(old);
    expect((await submitCoreIntents(RENAMES)).ok).toBe(true);
    expect((await submitCoreIntents([RENAMES[0] as CoreIntent])).ok).toBe(true);
    const sent = old.submits();
    expect(JSON.stringify(sent[0])).toBe(JSON.stringify({ command: 'intent.batch', params: { intents: RENAMES.map((m) => ({ command: m.command, params: m.params })) }, actor: 'app' }));
    expect(fs.existsSync(file)).toBe(false);
  });

  it('r2 S2: a record left by a track-B session is never sent to a core without epochs', async () => {
    await leavePending(() => {
      fake.beforeGate = { errorCode: 'ENGINE_BUSY', error: 'busy', times: 100 };
    });
    expect(records()).toHaveLength(1);
    uninstallFakeCoreS6();
    const old = new FakeCoreS7();
    installFakeCoreS6(old);
    expect(await resumeIntentBatches()).toBe(true);
    expect(old.calls).toHaveLength(0);
    expect(records()).toHaveLength(1);
  });

  it('sends batchId, firstBaseSeq and firstBaseEpoch, with the record on disk before the send', async () => {
    let onDisk: ReturnType<typeof records> = [];
    fake.onNextSubmit = (): void => {
      onDisk = records();
    };
    expect((await submitCoreIntents(RENAMES)).ok).toBe(true);
    const sent = fake.batchSends[0] as Json;
    expect(sent).toMatchObject({ command: 'intent.batch', batchId: `${NONCE}:1`, firstBaseSeq: 3, firstBaseEpoch: EPOCH0 });
    expect(onDisk).toHaveLength(1);
    expect(onDisk[0]?.request).toEqual(sent);
    expect(onDisk[0]).toMatchObject({ documentId: IDS.project, packagePath: PACKAGE_PATH, firstBaseSeq: 3, firstBaseEpoch: EPOCH0 });
    expect(records()).toHaveLength(0);
    await submitCoreIntents([RENAMES[0] as CoreIntent]);
    expect(fake.submits().at(-1)).not.toHaveProperty('batchId');
  });

  it("firstBaseSeq is never above the caller's baseSeq; a first send's SEQ_CONFLICT is a plain refusal, no re-read", async () => {
    const resync = jest.spyOn(doc(), 'resync');
    const r = await submitCoreIntents(RENAMES, { baseSeq: 2 });
    expect((r as CoreWriteFailure).errorCode).toBe('SEQ_CONFLICT');
    expect(fake.batchSends[0]).toMatchObject({ baseSeq: 2, firstBaseSeq: 2 });
    expect(resync).not.toHaveBeenCalled();
    expect(fake.seq).toBe(3);
    expect(records()).toHaveLength(0);
  });

  it("r2 N2: a first send's -32602 is a definite refusal without a re-read", async () => {
    const resync = jest.spyOn(doc(), 'resync');
    fake.beforeGate = { errorCode: 'INVALID_PARAMS', error: 'Invalid params: /params', details: { pointer: '/params' }, times: 1 };
    const r = await submitCoreIntents(RENAMES);
    expect((r as CoreWriteFailure).errorCode).toBe('INVALID_PARAMS');
    expect(resync).not.toHaveBeenCalled();
    expect(records()).toHaveLength(0);
  });

  it('r2 S7: the close barrier on the first send: nothing to confirm, the record goes', async () => {
    fake.beforeGate = { errorCode: 'ENGINE_BUSY', error: 'closing', details: { why: 'closing' }, times: 1 };
    const r = await submitCoreIntents(RENAMES);
    expect((r as CoreWriteFailure).errorCode).toBe('PROJECT_CLOSING');
    expect(records()).toHaveLength(0);
  });
});

describe('S-504 re-sent exactly until it resolves', () => {
  it('a retry after a lost reply replays: applied once, the same bytes; currentHeadSeq is learned', async () => {
    fake.loseNextReply = true;
    let n = 0;
    fake.beforeBatch = (): void => {
      if (++n === 2) silentEdit('Pad X');
    };
    const r = await submitCoreIntents(RENAMES);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data).toMatchObject({ seq: 4, changed: true, replayed: true, currentHeadSeq: 5, openEpoch: fake.openEpoch });
    expect(fake.batchSends[1]).toStrictEqual(fake.batchSends[0]);
    expect(fake.seq).toBe(5);
    expect(doc().basePoint()).toEqual({ seq: 5, openEpoch: EPOCH0 });
    expect(records()).toHaveLength(0);
  });

  it('r2 S7: a dropped link (no code: UNCERTAIN) re-sends and replays', async () => {
    fake.dropNextReply = true;
    const r = await submitCoreIntents(RENAMES);
    expect(r.ok && r.data.replayed).toBe(true);
    expect(fake.batchSends).toHaveLength(2);
    expect(fake.seq).toBe(4);
  });

  it('BATCH_IN_FLIGHT is retried under the same id until it answers', async () => {
    fake.inFlightTimes = 2;
    expect((await submitCoreIntents(RENAMES)).ok).toBe(true);
    expect(fake.batchSends).toHaveLength(3);
    expect(new Set(fake.batchSends.map((s) => JSON.stringify(s))).size).toBe(1);
    expect(fake.seq).toBe(4);
  });

  it(`r2 S7: the try cap (${RESEND_MAX_TRIES}) ends a call; B2: it answers BATCH_CONFIRMING, never "retry"`, async () => {
    fake.beforeGate = { errorCode: 'ENGINE_BUSY', error: 'busy', times: 100 };
    const r = (await submitCoreIntents(RENAMES)) as CoreWriteFailure;
    expect(RESEND_MAX_TRIES).toBe(8);
    expect(fake.batchSends).toHaveLength(8);
    expect(r).toMatchObject({ errorCode: BATCH_CONFIRMING, error: CONFIRMING_OWN_MESSAGE, retryable: false });
    const t = coreFailureResult('scene_set_context', r, 'scene');
    expect(t.error).toBe('change_being_confirmed');
    expect(t.remediation).toMatchObject({ retryable: false });
    expect(JSON.stringify(t.remediation)).toContain('Re-read');
    expect(records()).toHaveLength(1);
    expect(records()[0]?.failedCalls).toBe(1);
  });

  it('r2 S3: the budget is wall clock, tries included: a try that never answers ends the call', async () => {
    fake.hangNext = true;
    setDeps({ budgetMs: 50 });
    const t0 = Date.now();
    const r = (await submitCoreIntents(RENAMES)) as CoreWriteFailure;
    expect(r.errorCode).toBe(BATCH_CONFIRMING);
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(fake.batchSends).toHaveLength(1);
  });

  it('a restart resumes the record and re-sends it EXACTLY (the original epoch); the kept line replays', async () => {
    const f = await leavePending(() => {
      fake.loseNextReply = true;
    });
    expect(f.errorCode).toBe(BATCH_CONFIRMING);
    expect(fake.seq).toBe(4);
    const original = fake.batchSends[0] as Json;
    relaunch('zyxwvutsrqponmlkjihg');
    fake.reopen();
    reinstall();
    expect(await resumeIntentBatches()).toBe(true);
    const resent = fake.batchSends.at(-1) as Json;
    expect(resent).toStrictEqual(original);
    expect(resent.firstBaseEpoch).toBe(EPOCH0);
    expect(fake.seq).toBe(4);
    expect(records()).toHaveLength(0);
  });

  it('a record of another package with the same id is not sent while the identity is unsettled; once ok it is', async () => {
    await leavePending(() => {
      fake.loseNextReply = true;
    });
    const [rec] = records();
    if (!rec) throw new Error('no record');
    store.put({ ...rec, packagePath: '/elsewhere/Copy.sasproject' });
    const sends = fake.batchSends.length;
    expect(await resumeIntentBatches()).toBe(true);
    expect(fake.batchSends.length).toBe(sends);
    expect(records()).toHaveLength(1);
    setCurrentCoreProject(coreState({ identity: { state: 'ok', why: null, copiedFrom: null, retryable: false, otherPath: null, errno: null } }));
    expect(await resumeIntentBatches()).toBe(true);
    expect(fake.batchSends.length).toBe(sends + 1);
    expect(records()).toHaveLength(0);
  });
});

describe('S-504 resolution by resync (obligation 8)', () => {
  it('a reopen gives BATCH_ID_EXPIRED {reopened} at the open: resolved by a re-read, nothing applies', async () => {
    await leavePending(() => {
      fake.failNext = { errorCode: 'RPC_TIMEOUT', error: 'timed out' };
    });
    expect(fake.seq).toBe(3);
    fake.reopen();
    reinstall();
    const resync = jest.spyOn(doc(), 'resync');
    expect(await resumeIntentBatches()).toBe(false);
    expect(resync).toHaveBeenCalled();
    expect(fake.seq).toBe(3);
    expect(records()).toHaveLength(0);
    expect(warnings.some((w) => w.includes('could not be confirmed (BATCH_ID_EXPIRED)'))).toBe(true);
    expect(notices).toHaveLength(1);
  });

  it('in a call: a re-send after the core reopened is EXPIRED → BATCH_OUTCOME_UNKNOWN, the project re-read', async () => {
    fake.failNext = { errorCode: 'RPC_TIMEOUT', error: 'timed out' };
    const resync = jest.spyOn(doc(), 'resync');
    setDeps({ sleep: async (): Promise<void> => fake.reopen() });
    const f = (await submitCoreIntents(RENAMES)) as CoreWriteFailure;
    expect(f.errorCode).toBe(BATCH_OUTCOME_UNKNOWN);
    expect(f.details).toMatchObject({ cause: 'BATCH_ID_EXPIRED', coreDetails: { reason: 'reopened' } });
    expect(resync).toHaveBeenCalled();
    expect(fake.batchSends[1]).toStrictEqual(fake.batchSends[0]);
    expect(records()).toHaveLength(0);
    expect(coreFailureResult('scene_set_context', f).error).toBe('write_fate_unknown');
  });

  it("the accepted deviation: a RE-SEND's SEQ_CONFLICT resolves by a re-read (BATCH_OUTCOME_UNKNOWN), never re-based", async () => {
    fake.failNext = { errorCode: 'RPC_TIMEOUT', error: 'timed out' };
    setDeps({ sleep: async (): Promise<void> => silentEdit('Pad Y') });
    const resync = jest.spyOn(doc(), 'resync');
    const f = (await submitCoreIntents(RENAMES, { baseSeq: 3 })) as CoreWriteFailure;
    expect(f.errorCode).toBe(BATCH_OUTCOME_UNKNOWN);
    expect(f.details).toMatchObject({ cause: 'SEQ_CONFLICT' });
    expect(fake.batchSends).toHaveLength(2);
    expect(fake.batchSends[1]).toStrictEqual(fake.batchSends[0]);
    expect(resync).toHaveBeenCalled();
    expect(fake.seq).toBe(4);
  });

  it('r2 S7: trimmed (its line pruned, its store entry evicted) → BATCH_OUTCOME_UNKNOWN', async () => {
    fake.loseNextReply = true;
    setDeps({
      sleep: async (): Promise<void> => {
        fake.evict(String(fake.batchSends[0]?.batchId));
        fake.trimTo(5);
      },
    });
    const f = (await submitCoreIntents(RENAMES)) as CoreWriteFailure;
    expect(f.errorCode).toBe(BATCH_OUTCOME_UNKNOWN);
    expect(f.details).toMatchObject({ coreDetails: { reason: 'trimmed' } });
    expect(fake.seq).toBe(4);
  });

  it('r2 S7: replyNotKept (the null form, its line gone) → BATCH_OUTCOME_UNKNOWN', async () => {
    fake.loseNextReply = true;
    setDeps({ sleep: async (): Promise<void> => fake.replyNotKept(String(fake.batchSends[0]?.batchId)) });
    const f = (await submitCoreIntents(RENAMES)) as CoreWriteFailure;
    expect(f.errorCode).toBe(BATCH_OUTCOME_UNKNOWN);
    expect(f.details).toMatchObject({ coreDetails: { reason: 'replyNotKept' } });
    expect(fake.seq).toBe(4);
  });

  it('a re-send with the current epoch instead of the original is BATCH_ID_REUSED → resync', async () => {
    await leavePending(() => {
      fake.loseNextReply = true;
    });
    fake.reopen();
    reinstall();
    const [rec] = records();
    if (!rec) throw new Error('no record');
    store.put({ ...rec, firstBaseEpoch: fake.openEpoch, request: { ...rec.request, firstBaseEpoch: fake.openEpoch } });
    const resync = jest.spyOn(doc(), 'resync');
    expect(await resumeIntentBatches()).toBe(false);
    expect(resync).toHaveBeenCalled();
    expect(fake.seq).toBe(4);
    expect(records()).toHaveLength(0);
    expect(warnings.some((w) => w.includes('could not be confirmed (BATCH_ID_REUSED)'))).toBe(true);
  });

  it("r4 (S-B): a FIRST send refused EXPIRED {reopened} means the document reopened under the write: refused, never re-sent into the new open", async () => {
    fake.reopen();
    const r = (await submitCoreIntents(RENAMES)) as CoreWriteFailure;
    expect(r.errorCode).toBe(PROJECT_CHANGED_WHILE_WAITING);
    expect(fake.batchSends).toHaveLength(1);
    expect(fake.batchSends[0]).toMatchObject({ batchId: `${NONCE}:1`, firstBaseEpoch: EPOCH0 });
    expect(fake.seq).toBe(3);
    expect(doc().getOpenEpoch()).toBe(fake.openEpoch);
    // Issued again in the new open, it goes through.
    expect((await submitCoreIntents(RENAMES)).ok).toBe(true);
    expect(fake.batchSends[1]).toMatchObject({ batchId: `${NONCE}:2`, firstBaseEpoch: fake.openEpoch });
  });

  it('r2 S7: a FIRST send refused EXPIRED {storeFloor} (another writer moved the head right after the open) passes from the re-read base', async () => {
    silentEdit('Pad Z');
    expect((await submitCoreIntents(RENAMES)).ok).toBe(true);
    expect(fake.batchSends).toHaveLength(2);
    expect(fake.batchSends[0]).toMatchObject({ firstBaseSeq: 3 });
    expect(fake.batchSends[1]).toMatchObject({ firstBaseSeq: 4 });
    expect(fake.seq).toBe(5);
  });

  it('r2 S7: EXPIRED twice: the second refusal goes back (one fresh retry only), worded as re-read', async () => {
    fake.beforeBatch = (): void => {
      fake.firstKeptSeq = 100; // trimmed every time, in the same open
    };
    const f = (await submitCoreIntents(RENAMES)) as CoreWriteFailure;
    expect(f.errorCode).toBe('BATCH_ID_EXPIRED');
    expect(fake.batchSends).toHaveLength(2);
    expect(fake.seq).toBe(3);
    expect(coreFailureResult('scene_set_context', f).error).toBe('write_fate_unknown');
  });

  it('r2 S7: the fake raises F (max) when a no-line store entry is evicted', async () => {
    const unchanged: CoreIntent[] = [
      { command: 'mix.setMute', params: { strip: IDS.bass, muted: false } },
      { command: 'mix.setMute', params: { strip: IDS.lead, muted: false } },
    ];
    await submitCoreIntents([RENAMES[0] as CoreIntent]);
    const r = await submitCoreIntents(unchanged);
    expect(r.ok && r.data.changed).toBe(false);
    fake.evict(String(fake.batchSends[0]?.batchId));
    expect(fake.floor).toBe(4);
  });
});

describe('S-504 r2 B1/S4/S6: one ordered lane per document', () => {
  it('r3: a write behind an unresolved record answers BATCH_CONFIRMING (not sent); the next failing call abandons it by a re-read, for good', async () => {
    expect(MAX_FAILED_CALLS).toBe(3);
    const own = await leavePending(() => {
      fake.beforeGate = { errorCode: 'ENGINE_BUSY', error: 'busy', times: 100 };
    });
    expect(own.errorCode).toBe(BATCH_CONFIRMING);
    const singles = (): number => fake.submits().filter((s) => s.batchId === undefined).length;
    const before = singles();
    setDeps({ budgetMs: 0 });
    const edit: CoreIntent[] = [{ command: 'track.rename', params: { trackId: IDS.drums, name: 'Newer' } }];
    // Step 1: the first write behind it is refused, not sent; the record stays (its second failed call).
    const behind = (await submitCoreIntents(edit)) as CoreWriteFailure;
    expect(behind).toMatchObject({ errorCode: BATCH_CONFIRMING, error: CONFIRMING_MESSAGE, retryable: false });
    expect(singles()).toBe(before);
    expect(records()).toHaveLength(1);
    expect(records()[0]?.failedCalls).toBe(2);
    expect(notices).toHaveLength(0);
    // Step 2: the next failing call resolves it by a re-read and drops it; its own write is not sent either.
    const third = (await submitCoreIntents(edit)) as CoreWriteFailure;
    expect(third.errorCode).toBe(BATCH_OUTCOME_UNKNOWN);
    expect(singles()).toBe(before);
    expect(records()).toHaveLength(0);
    expect(notices).toHaveLength(1);
    // The core frees up: the dropped record is never re-sent, the next writes go through.
    fake.beforeGate = null;
    const sends = fake.batchSends.length;
    setDeps();
    expect((await submitCoreIntents([{ command: 'track.rename', params: { trackId: IDS.drums, name: 'Newer' } }])).ok).toBe(true);
    expect((await submitCoreIntents(OTHER)).ok).toBe(true);
    expect(fake.batchSends.length).toBe(sends + 1);
    expect(JSON.stringify(fake.project)).not.toContain('Bass 2');
    expect(JSON.stringify(fake.project)).toContain('Lead 3');
  });

  it('undo waits in the lane too: behind an unresolved record it is not sent', async () => {
    await leavePending(() => {
      fake.beforeGate = { errorCode: 'ENGINE_BUSY', error: 'busy', times: 100 };
    });
    setDeps({ budgetMs: 0 });
    const r = await stepCore(true);
    expect(r.ok).toBe(false);
    expect(fake.calls.some((c) => c.method === 'intent.undo')).toBe(false);
  });

  it('S6: concurrent batches are serialised: a later call never overtakes an earlier one still re-sending', async () => {
    fake.loseNextReply = true;
    const [a, b] = await Promise.all([submitCoreIntents(RENAMES), submitCoreIntents(OTHER)]);
    expect(a.ok && b.ok).toBe(true);
    expect(fake.batchSends.map((s) => s.batchId)).toEqual([`${NONCE}:1`, `${NONCE}:1`, `${NONCE}:2`]);
    expect(fake.seq).toBe(5);
  });

  it('S4: at the next open a record still unconfirmed is resolved by a re-read and dropped (one notice)', async () => {
    await leavePending(() => {
      fake.beforeGate = { errorCode: 'ENGINE_BUSY', error: 'busy', times: 100 };
    });
    fake.reopen();
    reinstall();
    expect(await resumeIntentBatches()).toBe(false);
    expect(records()).toHaveLength(0);
    expect(notices).toHaveLength(1);
  });

  it('N5: a record older than 30 days is dropped by a re-read, never sent', async () => {
    await leavePending(() => {
      fake.beforeGate = { errorCode: 'ENGINE_BUSY', error: 'busy', times: 100 };
    });
    fake.beforeGate = null;
    const sends = fake.batchSends.length;
    clock += 31 * 24 * 3600 * 1000;
    expect(await resumeIntentBatches()).toBe(false);
    expect(fake.batchSends.length).toBe(sends);
    expect(records()).toHaveLength(0);
  });
});

describe('S-504 r4: after a drain, across a switch, and within the budget', () => {
  const CHORDS: CoreIntent[] = [
    { command: 'scene.setKey', params: { sceneId: IDS.verse, key: { root: 'D', mode: 'minor' } } },
    { command: 'scene.setChords', params: { sceneId: IDS.verse, chords: { locked: false, seed: null, segments: [{ chord: 'D:min', bars: 4 }] } } },
  ];

  it('S-A: chords saved (CONFIRMING: committed, reply lost), then Cmd-Z: the drain confirms the chords and the undo is NOT sent', async () => {
    await submitCoreIntents([RENAMES[0] as CoreIntent]); // the edit the user means to undo
    const own = await leavePending(() => {
      fake.beforeGate = null;
      fake.loseNextReply = true;
    });
    expect(own.errorCode).toBe(BATCH_CONFIRMING);
    const seq = fake.seq;
    const r = (await stepCore(true)) as CoreWriteFailure;
    expect(r).toMatchObject({ errorCode: EARLIER_CHANGE_LANDED, error: EARLIER_CHANGE_LANDED_MESSAGE, retryable: false, details: { behind: true } });
    expect(fake.calls.some((c) => c.method === 'intent.undo')).toBe(false);
    expect(fake.seq).toBe(seq);
    expect(records()).toHaveLength(0);
    const t = coreFailureResult('user_undo', r);
    expect(t.error).toBe('earlier_change_landed');
    expect(t.remediation).toMatchObject({ retryable: false });
    // Looked again: the next undo goes through.
    expect((await stepCore(true)).ok).toBe(true);
  });

  it('S-A: the repeated change (CONFIRMING, then the same save again): the old one lands, the repeat is NOT sent', async () => {
    await leavePending(() => {
      fake.loseNextReply = true;
    });
    void CHORDS;
    const r = (await submitCoreIntents(RENAMES)) as CoreWriteFailure;
    expect(r.errorCode).toBe(EARLIER_CHANGE_LANDED);
    expect(fake.batchSends.map((x) => x.batchId)).toEqual([`${NONCE}:1`, `${NONCE}:1`]);
    expect(fake.seq).toBe(4);
  });

  it('S-A with the chord batch itself', async () => {
    fake.loseNextReply = true;
    setDeps({ budgetMs: 0 });
    expect(((await submitCoreIntents(CHORDS)) as CoreWriteFailure).errorCode).toBe(BATCH_CONFIRMING);
    setDeps();
    expect(((await submitCoreIntents(CHORDS)) as CoreWriteFailure).errorCode).toBe(EARLIER_CHANGE_LANDED);
    expect(fake.batchSends).toHaveLength(2);
  });

  it('S-B: writes queued behind a long holder are refused after a project switch: nothing reaches the new project (undo, redo, setTempo)', async () => {
    fake.hangNext = true;
    setDeps({ budgetMs: 300 });
    const holder = submitCoreIntents(RENAMES);
    const undo = stepCore(true);
    const redo = stepCore(false);
    const tempo = submitCoreIntents([{ command: 'project.setTempo', params: { bpm: 99 } }]);
    const batch = submitCoreIntents(OTHER);
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    expect(fake.batchSends).toHaveLength(1);
    setCurrentCoreProject(coreState({ uuid: 'ffffffff-ffff-4fff-8fff-ffffffffffff', path: '/x/Other.sasproject', id: 'core:/x/Other.sasproject', openedAt: 1 }));
    const [h, u, rd, t, b] = await Promise.all([holder, undo, redo, tempo, batch]);
    // The holder's own re-send is not sent into the new project either: its record waits for its own document's open.
    expect((h as CoreWriteFailure).errorCode).toBe(PROJECT_CHANGED_WHILE_WAITING);
    expect(records()).toHaveLength(1);
    expect(fake.seq).toBe(3);
    for (const r of [u, rd, t, b]) expect((r as CoreWriteFailure).errorCode).toBe(PROJECT_CHANGED_WHILE_WAITING);
    expect(fake.calls.some((c) => c.method === 'intent.undo' || c.method === 'intent.redo')).toBe(false);
    expect(fake.submits().some((x) => x.command === 'project.setTempo')).toBe(false);
    expect(fake.batchSends).toHaveLength(1);
    expect(coreFailureResult('project_set_tempo', t as CoreWriteFailure).remediation).toMatchObject({ retryable: false });
  });

  it.each(['accepted', 'expired', 'recovered', 'same-id'])('isolates delayed batch settlement on reopen (%s)', async mode => {
    if (mode === 'recovered') {
      await leavePending(() => { fake.loseNextReply = true; });
      expect(records()).toHaveLength(1);
    }
    if (mode === 'expired') fake.reopen();
    const send = fake.coreIntentSubmit.bind(fake);
    const learned = jest.fn();
    const refreshed = jest.fn(async () => undefined);
    // The engine saw the request, but another opening is already displayed
    // by the time the reply reaches the persistent batch lane.
    fake.coreIntentSubmit = async params => {
      const reply = await send(params);
      if (mode === 'same-id') setCurrentCoreProject(coreState());
      else setCurrentCoreProject(coreState({ openedAt: 99 }));
      jest.spyOn(doc(), 'noteReply').mockImplementation(learned);
      jest.spyOn(doc(), 'resync').mockImplementation(refreshed);
      return reply;
    };
    const first = mode === 'recovered' ? resumeIntentBatches() : submitCoreIntents(RENAMES);
    const follower = submitCoreIntents(OTHER);
    const undo = stepCore(true);
    const [outcome, next, step] = await Promise.all([first, follower, undo]);
    if (mode === 'accepted' || mode === 'same-id') {
      expect(outcome).toMatchObject({ ok: true, data: { seq: 4, caughtUp: false } });
    }
    if (mode === 'expired') expect(outcome).toMatchObject({ ok: false });
    expect(records()).toHaveLength(0);
    expect(fake.batchSends).toHaveLength(mode === 'recovered' ? 2 : 1);
    expect(next).toMatchObject({ ok: false, errorCode: PROJECT_CHANGED_WHILE_WAITING });
    expect(step).toMatchObject({ ok: false, errorCode: PROJECT_CHANGED_WHILE_WAITING });
    expect(learned).not.toHaveBeenCalled();
    expect(refreshed).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
  });

  it('S-B: the same document reopened (a new epoch) while a write waited: refused too', async () => {
    fake.hangNext = true;
    setDeps({ budgetMs: 300 });
    const holder = submitCoreIntents(RENAMES);
    const tempo = submitCoreIntents([{ command: 'project.setTempo', params: { bpm: 99 } }]);
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    fake.reopen();
    doc().noteReply(fake.seq, fake.openEpoch);
    await holder;
    expect(((await tempo) as CoreWriteFailure).errorCode).toBe(PROJECT_CHANGED_WHILE_WAITING);
  });

  it('S-C: the budget starts when the write is issued: queued past it, it is refused unsent', async () => {
    fake.hangNext = true;
    let t = clock;
    setDeps({ budgetMs: 300, now: (): number => t });
    const holder = submitCoreIntents(RENAMES);
    const tempo = submitCoreIntents([{ command: 'project.setTempo', params: { bpm: 99 } }]);
    t += 5_000; // the holder's hung try outlives the queued write's budget
    await holder;
    const r = (await tempo) as CoreWriteFailure;
    expect(r).toMatchObject({ errorCode: 'ENGINE_BUSY', retryable: true, details: { behind: true, why: 'queuedPastBudget' } });
    expect(fake.submits().some((x) => x.command === 'project.setTempo')).toBe(false);
  });

  it('S-C: an in-lane re-read is bounded by the call budget (a hung snapshot never stalls the write)', async () => {
    await leavePending(() => {
      fake.beforeGate = { errorCode: 'ENGINE_BUSY', error: 'busy', times: 100 };
    });
    setDeps({ budgetMs: 200 });
    expect(((await submitCoreIntents([OTHER[0] as CoreIntent])) as CoreWriteFailure).errorCode).toBe(BATCH_CONFIRMING);
    jest.spyOn(doc(), 'resync').mockReturnValue(new Promise<void>(() => undefined));
    const t0 = Date.now();
    const r = (await submitCoreIntents([OTHER[0] as CoreIntent])) as CoreWriteFailure;
    expect(r.errorCode).toBe(BATCH_OUTCOME_UNKNOWN);
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  it('N-a: a write refused behind a record says nothing of it was sent (a distinct detail and envelope)', async () => {
    await leavePending(() => {
      fake.beforeGate = { errorCode: 'ENGINE_BUSY', error: 'busy', times: 100 };
    });
    setDeps({ budgetMs: 0 });
    const r = (await submitCoreIntents([OTHER[0] as CoreIntent])) as CoreWriteFailure;
    expect(r).toMatchObject({ errorCode: BATCH_CONFIRMING, error: CONFIRMING_MESSAGE, details: { behind: true } });
    const t = coreFailureResult('track_rename', r, 'track');
    expect(t.error).toBe('earlier_change_pending');
    expect(JSON.stringify(t.remediation)).toContain('Nothing of this call was sent');
    const third = (await submitCoreIntents([OTHER[0] as CoreIntent])) as CoreWriteFailure;
    expect(third).toMatchObject({ errorCode: BATCH_OUTCOME_UNKNOWN, details: { behind: true } });
    expect(third.error).toContain('nothing of this call was sent');
    expect(coreFailureResult('track_rename', third, 'track').error).toBe('earlier_change_pending');
  });

  it('N-b: a paired baseEpoch while the read model holds none is refused "being re-read", nothing sent', async () => {
    uninstallFakeCoreS6();
    const old = new FakeCoreS7();
    installFakeCoreS6(old);
    const r = (await submitCoreIntents([OTHER[0] as CoreIntent], { baseSeq: 3, baseEpoch: EPOCH0 })) as CoreWriteFailure;
    expect(r).toMatchObject({ errorCode: 'ENGINE_BUSY', retryable: true });
    expect(old.submits()).toHaveLength(0);
    expect((await submitCoreIntents([OTHER[0] as CoreIntent], { baseSeq: 3, baseEpoch: null })).ok).toBe(true);
  });

  it('N-c: the failed-call count lives in memory too: a failed persist still abandons on the third call', async () => {
    await leavePending(() => {
      fake.beforeGate = { errorCode: 'ENGINE_BUSY', error: 'busy', times: 100 };
    });
    jest.spyOn(store, 'put').mockImplementation(() => {
      throw new Error('ENOSPC (test)');
    });
    setDeps({ budgetMs: 0 });
    expect(((await submitCoreIntents([OTHER[0] as CoreIntent])) as CoreWriteFailure).errorCode).toBe(BATCH_CONFIRMING);
    expect(records()[0]?.failedCalls).toBe(1);
    expect(((await submitCoreIntents([OTHER[0] as CoreIntent])) as CoreWriteFailure).errorCode).toBe(BATCH_OUTCOME_UNKNOWN);
    expect(records()).toHaveLength(0);
  });

  it('N-d: a record last answered BATCH_IN_FLIGHT is never abandoned on the count; it holds the lane until its fate shows', async () => {
    await leavePending(() => {
      fake.inFlightTimes = 100;
    });
    setDeps({ budgetMs: 0 });
    expect(((await submitCoreIntents([OTHER[0] as CoreIntent])) as CoreWriteFailure).errorCode).toBe(BATCH_CONFIRMING);
    expect(((await submitCoreIntents([OTHER[0] as CoreIntent])) as CoreWriteFailure).errorCode).toBe(BATCH_CONFIRMING);
    expect(records()).toHaveLength(1);
    expect(notices).toHaveLength(0);
    fake.inFlightTimes = 0;
    expect(((await submitCoreIntents([OTHER[0] as CoreIntent])) as CoreWriteFailure).errorCode).toBe(EARLIER_CHANGE_LANDED);
    expect(JSON.stringify(fake.project)).toContain('Bass 2');
    expect(records()).toHaveLength(0);
  });
});

describe('S-504 r3 N3: a baseSeq goes with the epoch it was read under', () => {
  async function moveToNewOpen(): Promise<void> {
    fake.reopen();
    await submitCoreIntents([RENAMES[0] as CoreIntent]);
    await doc().whenIdle();
    expect(doc().getOpenEpoch()).toBe(fake.openEpoch);
  }

  it('a batch whose baseSeq was read in an earlier open is refused "being re-read", nothing sent', async () => {
    await moveToNewOpen();
    const sends = fake.batchSends.length;
    const r = (await submitCoreIntents(RENAMES, { baseSeq: fake.seq, baseEpoch: EPOCH0 })) as CoreWriteFailure;
    expect(r).toMatchObject({ errorCode: 'ENGINE_BUSY', details: { why: 'baseSeqOfAnotherOpen' }, retryable: true });
    expect(r.error).toContain('being re-read');
    expect(fake.batchSends.length).toBe(sends);
    expect(records()).toHaveLength(0);
  });

  it('a single intent too; with the current epoch both are sent', async () => {
    await moveToNewOpen();
    const before = fake.submits().length;
    const r = (await submitCoreIntents([OTHER[0] as CoreIntent], { baseSeq: fake.seq, baseEpoch: EPOCH0 })) as CoreWriteFailure;
    expect(r.errorCode).toBe('ENGINE_BUSY');
    expect(fake.submits().length).toBe(before);
    expect((await submitCoreIntents([OTHER[0] as CoreIntent], { baseSeq: fake.seq, baseEpoch: fake.openEpoch })).ok).toBe(true);
    expect((await submitCoreIntents(RENAMES, { baseSeq: fake.seq, baseEpoch: fake.openEpoch })).ok).toBe(true);
  });
});

describe('S-504 COPY_TOO_LARGE is a definite refusal with words', () => {
  it('says nothing was copied, how large, the limit, and never "retry"', () => {
    const f = coreWriteFailure({
      ok: false,
      errorCode: 'COPY_TOO_LARGE',
      error: 'the copy would rewrite 209715200 bytes of data (at most 134217728): nothing was copied',
      details: { bytes: 200 * MIB, limit: 128 * MIB, retryable: false },
    }) as CoreWriteFailure;
    expect(f.retryable).toBe(false);
    expect(f.error).toBe(
      'Nothing was copied: the copy is too large to make in one step (200 MB of panel and clip data). The limit for one copy is 128 MB. Copy fewer tracks at a time, or remove unused data from the source first.'
    );
    expect(f.error.toLowerCase()).not.toContain('retry');
    const t = coreFailureResult('scene_duplicate', f, 'scene');
    expect(t.error).toBe('copy_too_large');
    expect(t.remediation).toMatchObject({ retryable: false });
    expect(classifyIntentBatchReply(f, false)).toBe('refused');
  });

  it('through a batch: refused, the record removed, nothing re-sent', async () => {
    fake.failNext = { errorCode: 'COPY_TOO_LARGE', error: 'too large', details: { bytes: 130 * MIB, limit: 128 * MIB, retryable: false } };
    const r = (await submitCoreIntents(RENAMES)) as CoreWriteFailure;
    expect(r.errorCode).toBe('COPY_TOO_LARGE');
    expect(r.error).toContain('130 MB');
    expect(fake.batchSends).toHaveLength(1);
    expect(records()).toHaveLength(0);
  });
});

describe('S-504 the in-flight store (r2 S1)', () => {
  it('an unreadable file is set aside, never overwritten, and the document is re-read once', async () => {
    fs.writeFileSync(file, '{not json');
    relaunch(NONCE);
    const resync = jest.spyOn(doc(), 'resync');
    expect(await resumeIntentBatches()).toBe(true);
    expect(resync).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(dir).some((n) => n.startsWith('core-intent-inflight.json.unreadable-'))).toBe(true);
    expect(await resumeIntentBatches()).toBe(true);
    expect(resync).toHaveBeenCalledTimes(1);
  });

  it('a read error that is not "absent" never blocks writes: one re-read, then batches go on (unpersisted); the file is left alone', async () => {
    fs.mkdirSync(file);
    relaunch(NONCE);
    const resync = jest.spyOn(doc(), 'resync');
    expect((await submitCoreIntents(RENAMES)).ok).toBe(true);
    expect((await submitCoreIntents(OTHER)).ok).toBe(true);
    expect(resync).toHaveBeenCalledTimes(1);
    expect(fake.batchSends.map((s) => s.batchId)).toEqual([`${NONCE}:1`, `${NONCE}:2`]);
    expect(fs.statSync(file).isDirectory()).toBe(true);
    expect(fs.readdirSync(file)).toHaveLength(0);
    expect(warnings.some((w) => w.includes('could not be written'))).toBe(true);
  });

  it('buildIntentBatchRequest refuses data writes and nested batches', () => {
    expect(buildIntentBatchRequest([{ command: 'entity.setData', params: {} }, RENAMES[0] as CoreIntent], { actor: 'app' }).ok).toBe(false);
    expect(buildIntentBatchRequest([{ command: 'intent.batch', params: {} }, RENAMES[0] as CoreIntent], { actor: 'app' }).ok).toBe(false);
  });

  it('the app deps (no test seam) send a batch with an id', async () => {
    _setIntentBatchDepsForTests(null);
    const r = await submitIntentBatch(RENAMES, { actor: 'app' });
    expect(r.ok).toBe(true);
    expect(fake.batchSends).toHaveLength(1);
  });
});

it('S-639 composition refuses behind another actor recovery without draining or claiming it', async () => {
  const { runInCoreOperationGuard, captureCoreOperationGuard } = await import('../core-operation-guard');
  const { observeCoreMutations } = await import('../core-mutation-evidence');
  const { runInCoreWrite } = await import('../core-write-context');
  await runInCoreWrite({ actor: 'cli', group: 'plan:earlier', seqs: [] }, () => leavePending(() => { fake.beforeGate = { errorCode: 'ENGINE_BUSY', error: 'busy', times: 100 }; }));
  const before = fake.calls.length; const saved = records(); expect(saved.length).toBeGreaterThan(0);
  const check = captureCoreOperationGuard('composition moved'); const evidence: unknown[] = [];
  observeCoreMutations(check, e => evidence.push(e));
  const r = await runInCoreOperationGuard(check, () => submitCoreIntents(OTHER, { baseSeq: doc().getDocument()!.seq, baseEpoch: doc().getOpenEpoch() }));
  expect(r).toMatchObject({ ok: false, errorCode: 'BATCH_CONFIRMING' }); expect(fake.calls).toHaveLength(before); expect(evidence).toEqual([]); expect(records()).toEqual(saved);
  fake.beforeGate = null; await resumeIntentBatches(); expect(records()).toEqual([]);
});
