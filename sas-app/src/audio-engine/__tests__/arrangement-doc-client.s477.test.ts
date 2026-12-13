/**
 * S-477: the arrangement client obligations for the core (ADR 0008 amendment 2026-11-03, App obligations 1-5).
 *
 * Pins, beside each obligation, that the legacy path is unchanged: the C++ engine serves none of the core's
 * arrangement document methods (METHOD_NOT_FOUND) and ignores `baseSeq`; every other method keeps its timeout.
 */
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import type { Op } from '@signalsandsorcery/arranger-contract';

import { METHOD_NOT_FOUND, RPC_TIMEOUT, ENGINE_BUSY_PLUGIN_LOADING, type BridgeResult } from '../bridge-interface';
import { EngineClientCore, RpcTimeoutError } from '../engine-client-core';
import { EngineClient } from '../engine-client';
import { AUTO_RETRIED_ENGINE_METHODS } from '../engine-busy';
import {
  ARRANGEMENT_DOC_MUTATIONS,
  ARRANGEMENT_DOC_TIMEOUT_MS,
  DEFAULT_RPC_TIMEOUT_MS,
  ENGINE_BUSY_ARR_APPLY,
  MAX_ARRANGEMENT_BATCH_OPS,
  SEQ_MISMATCH,
  WRITER_BUSY,
  CORE_COMMIT_DEADLINE_MS,
  rpcTimeoutFor,
  type ArrangementApplyOpsParams,
  type ArrangementDocReply,
  type ArrangementMutationReply,
  type ArrangementStepParams,
  type ArrangementUndoRemoteParams,
} from '../arrangement-doc-rpc';
import {
  ArrangementDocClient,
  arrangementDocClientOf,
  noteArrangementSessionChanged,
  remoteChunkLabel,
  splitRemoteBatch,
  type ArrangementDocTransport,
} from '../arrangement-doc-client';

const FOUR = ['arrangement.applyOps', 'arrangement.undo', 'arrangement.redo', 'arrangement.undoRemoteBatch'];

// ---------------------------------------------------------------------------------------------------------------
// A scripted transport: each method answers from a queue (the last answer repeats), every call is recorded.
// ---------------------------------------------------------------------------------------------------------------

type Call = { method: string; params: Record<string, unknown> };
type Answer<T> = BridgeResult<T> | ((params: Record<string, unknown>) => BridgeResult<T>);

class FakeCore implements ArrangementDocTransport {
  readonly calls: Call[] = [];
  private readonly script = new Map<string, Answer<unknown>[]>();

  on(method: string, ...answers: Answer<unknown>[]): this {
    this.script.set(method, answers);
    return this;
  }

  private answer<T>(method: string, params: Record<string, unknown>): BridgeResult<T> {
    this.calls.push({ method, params });
    const queue = this.script.get(method);
    if (!queue || queue.length === 0) return { ok: false, error: 'Method not found', errorCode: METHOD_NOT_FOUND };
    const next = queue.length > 1 ? queue.shift() : queue[0];
    const r = typeof next === 'function' ? next(params) : next;
    return r as BridgeResult<T>;
  }

  methods(): string[] {
    return this.calls.map((c: Call): string => c.method);
  }

  async arrangementGetDoc(arrangementId: string): Promise<BridgeResult<ArrangementDocReply>> {
    return this.answer('arrangement.getDoc', { arrangementId });
  }
  async arrangementApplyOps(params: ArrangementApplyOpsParams): Promise<BridgeResult<ArrangementMutationReply>> {
    return this.answer('arrangement.applyOps', { ...params });
  }
  async arrangementUndo(params: ArrangementStepParams): Promise<BridgeResult<ArrangementMutationReply>> {
    return this.answer('arrangement.undo', { ...params });
  }
  async arrangementRedo(params: ArrangementStepParams): Promise<BridgeResult<ArrangementMutationReply>> {
    return this.answer('arrangement.redo', { ...params });
  }
  async arrangementUndoRemoteBatch(params: ArrangementUndoRemoteParams): Promise<BridgeResult<ArrangementMutationReply>> {
    return this.answer('arrangement.undoRemoteBatch', { ...params });
  }
}

const doc = (seq: number): BridgeResult<ArrangementDocReply> => ({ ok: true, data: { seq, doc: null } });
const reply = (headSeq: number, seq: number | null = headSeq, extra: Partial<ArrangementMutationReply> = {}): BridgeResult<ArrangementMutationReply> => ({
  ok: true,
  data: { seq, headSeq, applied: [], dropped: [], ...extra },
});
const timeout: BridgeResult<never> = { ok: false, error: 'Request timeout: arrangement.applyOps', errorCode: RPC_TIMEOUT };
const busy: BridgeResult<never> = { ok: false, error: 'The arrangement apply queue is full (worker); retry', errorCode: ENGINE_BUSY_ARR_APPLY, details: { retryable: true } };

const op = (i: number): Op => ({ op: 'rename_arrangement', arrangementId: 'a1', name: `n${i}` }) as unknown as Op;
const ops = (n: number): Op[] => Array.from({ length: n }, (_: unknown, i: number): Op => op(i));

function clientOf(core: FakeCore, sleeps: number[] = [], clock = { t: 0 }): ArrangementDocClient {
  return new ArrangementDocClient(() => core, {
    sleep: async (ms: number): Promise<void> => {
      sleeps.push(ms);
      clock.t += ms;
    },
    now: (): number => clock.t,
    log: (): void => undefined,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Obligation 1: the timeout.
// ---------------------------------------------------------------------------------------------------------------

describe('obligation 1: 9 s for the four mutating methods only', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('rpcTimeoutFor raises the four names to 9 s and leaves every other method as asked', () => {
    expect(ARRANGEMENT_DOC_TIMEOUT_MS).toBe(9_000);
    expect([...ARRANGEMENT_DOC_MUTATIONS].sort()).toEqual([...FOUR].sort());
    for (const m of FOUR) {
      expect(rpcTimeoutFor(m)).toBe(9_000);
      expect(rpcTimeoutFor(m, 5_000)).toBe(9_000);
      expect(rpcTimeoutFor(m, 60_000)).toBe(60_000);
    }
    // Legacy: unchanged.
    expect(DEFAULT_RPC_TIMEOUT_MS).toBe(5_000);
    expect(rpcTimeoutFor('arrangement.getDoc')).toBe(5_000);
    expect(rpcTimeoutFor('transport.play')).toBe(5_000);
    expect(rpcTimeoutFor('arrangement.build', 120_000)).toBe(120_000);
    expect(rpcTimeoutFor('arrangement.patch', 60_000)).toBe(60_000);
    expect(rpcTimeoutFor('system.ping', 1_500)).toBe(1_500);
    expect(rpcTimeoutFor('plugin.load', 60_000)).toBe(60_000);
  });

  type SendRequest = (method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;

  /** A connected socket whose writes succeed and that never answers. */
  function silentEngine(): EngineClientCore {
    const eng = new EngineClientCore();
    Object.assign(eng as unknown as Record<string, unknown>, {
      socket: {},
      connected: true,
      enqueueWrite: async (): Promise<void> => undefined,
    });
    return eng;
  }

  const flush = async (): Promise<void> => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };

  /** The budget the request's timer fired at: not yet at budget - 1 ms, fired at the budget. */
  async function timesOutAfter(method: string, timeoutMs?: number): Promise<{ firedBy: number; timeoutMs: unknown }> {
    jest.useFakeTimers();
    const eng = silentEngine();
    const send = (eng as unknown as { sendRequest: SendRequest }).sendRequest.bind(eng);
    let settled: unknown = undefined;
    const p = send(method, {}, timeoutMs).catch((e: unknown): void => {
      settled = e;
    });
    await flush(); // the timer is armed a few microtasks into sendRequest
    const expected = rpcTimeoutFor(method, timeoutMs);
    jest.advanceTimersByTime(expected - 1);
    await flush();
    const early = settled !== undefined;
    jest.advanceTimersByTime(1);
    await flush();
    await p;
    return { firedBy: early ? -1 : settled !== undefined ? expected : -2, timeoutMs: (settled as { timeoutMs?: unknown } | undefined)?.timeoutMs };
  }

  it('sendRequest waits 9 s for arrangement.applyOps / undo / redo / undoRemoteBatch with no timeout given', async () => {
    for (const m of FOUR) {
      const r = await timesOutAfter(m);
      expect(r.timeoutMs).toBe(9_000);
      expect(r.firedBy).toBe(9_000);
    }
  });

  it('sendRequest keeps 5 s for getDoc and every legacy method (and an explicit budget as given)', async () => {
    expect(await timesOutAfter('arrangement.getDoc')).toEqual({ firedBy: 5_000, timeoutMs: 5_000 });
    expect(await timesOutAfter('transport.play')).toEqual({ firedBy: 5_000, timeoutMs: 5_000 });
    expect(await timesOutAfter('arrangement.stop')).toEqual({ firedBy: 5_000, timeoutMs: 5_000 });
    expect(await timesOutAfter('plugin.load', 2_000)).toEqual({ firedBy: 2_000, timeoutMs: 2_000 });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The mixin pass-throughs: the wire names and params; no timeout of their own (sendRequest's floor applies).
// ---------------------------------------------------------------------------------------------------------------

describe('the arrangement mixin pass-throughs', () => {
  it('send the core names with baseSeq and no explicit timeout', async () => {
    const eng = new EngineClient();
    const seen: Array<{ method: string; params: unknown; timeoutMs: unknown }> = [];
    (eng as unknown as { callMethod: (m: string, p: unknown, r?: number, t?: number) => Promise<BridgeResult<unknown>> }).callMethod = async (
      m: string,
      p: unknown,
      _r?: number,
      t?: number
    ): Promise<BridgeResult<unknown>> => {
      seen.push({ method: m, params: p, timeoutMs: t });
      return { ok: true, data: { seq: 1, headSeq: 1, applied: [], dropped: [] } };
    };
    await eng.arrangementGetDoc('a1');
    await eng.arrangementApplyOps({ arrangementId: 'a1', baseSeq: 3, ops: [op(0)], source: 'edit', label: 'Move' });
    await eng.arrangementUndo({ arrangementId: 'a1', baseSeq: 4 });
    await eng.arrangementRedo({ arrangementId: 'a1', baseSeq: 5 });
    await eng.arrangementUndoRemoteBatch({ arrangementId: 'a1', baseSeq: 6, seq: 2 });
    expect(seen).toEqual([
      { method: 'arrangement.getDoc', params: { arrangementId: 'a1' }, timeoutMs: undefined },
      { method: 'arrangement.applyOps', params: { arrangementId: 'a1', baseSeq: 3, ops: [op(0)], source: 'edit', label: 'Move' }, timeoutMs: undefined },
      { method: 'arrangement.undo', params: { arrangementId: 'a1', baseSeq: 4 }, timeoutMs: undefined },
      { method: 'arrangement.redo', params: { arrangementId: 'a1', baseSeq: 5 }, timeoutMs: undefined },
      { method: 'arrangement.undoRemoteBatch', params: { arrangementId: 'a1', baseSeq: 6, seq: 2 }, timeoutMs: undefined },
    ]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Obligation 5: baseSeq from headSeq, on every step.
// ---------------------------------------------------------------------------------------------------------------

describe('obligation 5: the next baseSeq is the last headSeq', () => {
  it('learns the head from getDoc once, then chains headSeq (never seq) into every step', async () => {
    const core = new FakeCore()
      .on('arrangement.getDoc', doc(10))
      .on('arrangement.applyOps', reply(11, 7))
      // a no-op undo's workspace seq is null; a pop marker moved the head
      .on('arrangement.undo', reply(12, null, { stepped: true, keptRemote: 1 }))
      .on('arrangement.redo', reply(13, 8, { stepped: true, keptRemote: 0 }))
      .on('arrangement.undoRemoteBatch', reply(14, 9, { stepped: true, keptRemote: 0 }));
    const client = clientOf(core);

    expect((await client.applyOps('a1', [op(0)], { source: 'edit', label: 'Move' })).baseSeq).toBe(10);
    expect(client.knownHeadSeq('a1')).toBe(11);
    expect((await client.undo('a1')).baseSeq).toBe(11);
    expect((await client.redo('a1')).baseSeq).toBe(12);
    expect((await client.undoRemoteBatch('a1', 5)).baseSeq).toBe(13);
    expect(client.knownHeadSeq('a1')).toBe(14);

    expect(core.calls).toEqual([
      { method: 'arrangement.getDoc', params: { arrangementId: 'a1' } },
      { method: 'arrangement.applyOps', params: { arrangementId: 'a1', baseSeq: 10, ops: [op(0)], source: 'edit', label: 'Move' } },
      { method: 'arrangement.undo', params: { arrangementId: 'a1', baseSeq: 11 } },
      { method: 'arrangement.redo', params: { arrangementId: 'a1', baseSeq: 12 } },
      { method: 'arrangement.undoRemoteBatch', params: { arrangementId: 'a1', baseSeq: 13, seq: 5 } },
    ]);
  });

  it('undoRemoteBatch without a seq sends none (the latest remote batch), still with baseSeq', async () => {
    const core = new FakeCore().on('arrangement.getDoc', doc(4)).on('arrangement.undoRemoteBatch', reply(4, null, { stepped: false, keptRemote: 0 }));
    await clientOf(core).undoRemoteBatch('a1');
    expect(core.calls[1]).toEqual({ method: 'arrangement.undoRemoteBatch', params: { arrangementId: 'a1', baseSeq: 4 } });
  });

  it('a nothing-to-undo answer keeps the head it reports', async () => {
    const core = new FakeCore().on('arrangement.getDoc', doc(4)).on('arrangement.undo', reply(4, null, { stepped: false, keptRemote: 0 }));
    const client = clientOf(core);
    await client.undo('a1');
    await client.undo('a1');
    expect(core.methods()).toEqual(['arrangement.getDoc', 'arrangement.undo', 'arrangement.undo']);
    expect(core.calls[2].params.baseSeq).toBe(4);
  });

  it('heads are per arrangement; forget() makes the next step re-read', async () => {
    const core = new FakeCore()
      .on('arrangement.getDoc', (p: Record<string, unknown>) => doc(p.arrangementId === 'a1' ? 1 : 50))
      .on('arrangement.undo', (p: Record<string, unknown>) => reply(Number(p.baseSeq) + 1));
    const client = clientOf(core);
    await client.undo('a1');
    await client.undo('a2');
    expect(client.knownHeadSeq('a1')).toBe(2);
    expect(client.knownHeadSeq('a2')).toBe(51);
    client.forget('a1');
    expect(client.knownHeadSeq('a1')).toBeUndefined();
    expect(client.knownHeadSeq('a2')).toBe(51);
    client.forget();
    expect(client.knownHeadSeq('a2')).toBeUndefined();
  });

  it('steps on one arrangement run one at a time, each on the head the last one left', async () => {
    const core = new FakeCore()
      .on('arrangement.getDoc', doc(0))
      .on('arrangement.undo', (p: Record<string, unknown>) => reply(Number(p.baseSeq) + 1));
    const client = clientOf(core);
    const all = await Promise.all([client.undo('a1'), client.undo('a1'), client.undo('a1')]);
    expect(all.map((r) => r.baseSeq)).toEqual([0, 1, 2]);
    expect(core.methods().filter((m: string): boolean => m === 'arrangement.getDoc')).toHaveLength(1);
  });

  it('SEQ_MISMATCH keeps the head the core names (no extra getDoc) and is not re-sent (S5)', async () => {
    const core = new FakeCore()
      .on('arrangement.getDoc', doc(3))
      .on('arrangement.applyOps', { ok: false, error: 'baseSeq 3 is not the head 9', errorCode: SEQ_MISMATCH, details: { seq: 9 } }, reply(10));
    const client = clientOf(core);
    const first = await client.applyOps('a1', [op(0)], { source: 'edit' });
    expect(first).toMatchObject({ ok: false, errorCode: SEQ_MISMATCH, baseSeq: 3, busyRetries: 0, seqMismatch: { headSeq: 9 } });
    expect(first.resend).toBeUndefined();
    expect(client.knownHeadSeq('a1')).toBe(9);
    const second = await client.applyOps('a1', [op(0)], { source: 'edit' });
    expect(second.baseSeq).toBe(9);
    expect(core.methods()).toEqual(['arrangement.getDoc', 'arrangement.applyOps', 'arrangement.applyOps']);
  });

  it('SEQ_MISMATCH reason "catalog" is its own refusal: head unmoved, a retry re-sends the same baseSeq (S5)', async () => {
    const core = new FakeCore()
      .on('arrangement.getDoc', doc(3))
      .on('arrangement.undo', { ok: false, error: 'catalog changed', errorCode: SEQ_MISMATCH, details: { seq: 3, reason: 'catalog' } }, reply(4));
    const client = clientOf(core);
    const first = await client.undo('a1');
    expect(first.seqMismatch).toEqual({ headSeq: 3, reason: 'catalog' });
    expect(first.fate).toBeUndefined();
    expect(first.resend).toBeDefined();
    const again = await client.retry(first);
    expect(again).toMatchObject({ ok: true, baseSeq: 3 });
    expect(client.knownHeadSeq('a1')).toBe(4);
  });

  it('a SEQ_MISMATCH with no seq in its details forgets the head', async () => {
    const core = new FakeCore().on('arrangement.getDoc', doc(3)).on('arrangement.redo', { ok: false, error: 'mismatch', errorCode: SEQ_MISMATCH });
    const client = clientOf(core);
    await client.redo('a1');
    expect(client.knownHeadSeq('a1')).toBeUndefined();
  });

  it('a typed refusal keeps the head and has nothing to retry', async () => {
    const core = new FakeCore().on('arrangement.getDoc', doc(3)).on('arrangement.redo', { ok: false, error: 'read only', errorCode: 'READ_ONLY' });
    const client = clientOf(core);
    const r = await client.redo('a1');
    expect(client.knownHeadSeq('a1')).toBe(3);
    expect(r.fate).toBeUndefined();
    expect(r.resend).toBeUndefined();
    expect((await client.retry(r)).errorCode).toBe('NOTHING_TO_RETRY');
    expect(core.methods()).toEqual(['arrangement.getDoc', 'arrangement.redo']);
  });

  it('steps on different arrangements do not wait for each other (one chain per arrangement)', async () => {
    let release: () => void = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const core = new FakeCore().on('arrangement.getDoc', doc(0)).on('arrangement.undo', reply(1));
    const slow = Object.create(core) as FakeCore;
    const client = new ArrangementDocClient(() => slow, { log: (): void => undefined });
    slow.arrangementUndo = async (params: ArrangementStepParams): Promise<BridgeResult<ArrangementMutationReply>> => {
      if (params.arrangementId === 'a1') await held;
      return core.arrangementUndo(params);
    };
    const a1 = client.undo('a1');
    const a2 = await client.undo('a2');
    expect(a2.ok).toBe(true);
    release();
    expect((await a1).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Obligation 2 (B2, S1): uncertain outcomes keep the original baseSeq; retry() is the one safe re-send.
// ---------------------------------------------------------------------------------------------------------------

describe('obligation 2: an uncertain step keeps its baseSeq and is re-sent only by retry()', () => {
  it('head unchanged on two re-reads, the second past the core commit deadline: not_applied', async () => {
    const sleeps: number[] = [];
    const core = new FakeCore().on('arrangement.getDoc', doc(5), doc(5), doc(5)).on('arrangement.undo', timeout, reply(6));
    const client = clientOf(core, sleeps);
    const r = await client.undo('a1');
    expect(r).toMatchObject({ ok: false, errorCode: RPC_TIMEOUT, baseSeq: 5, fate: { kind: 'not_applied', baseSeq: 5, headSeq: 5 } });
    expect(core.methods()).toEqual(['arrangement.getDoc', 'arrangement.undo', 'arrangement.getDoc', 'arrangement.getDoc']);
    // S1: the second re-read waited until 9 s + 8.6 s after the send (the fake clock moves only in sleep)
    expect(sleeps).toEqual([ARRANGEMENT_DOC_TIMEOUT_MS + CORE_COMMIT_DEADLINE_MS]);
    expect(client.knownHeadSeq('a1')).toBe(5);
    const again = await client.retry(r);
    expect(again.ok).toBe(true);
    expect(core.calls[4]).toEqual({ method: 'arrangement.undo', params: { arrangementId: 'a1', baseSeq: 5 } });
  });

  it('head unchanged once, then moved: uncertain (a late commit), head stays the original baseSeq', async () => {
    const core = new FakeCore().on('arrangement.getDoc', doc(5), doc(5), doc(6)).on('arrangement.applyOps', timeout);
    const client = clientOf(core);
    const r = await client.applyOps('a1', ops(2), { source: 'edit' });
    expect(r.fate).toEqual({ kind: 'uncertain', baseSeq: 5, cause: 'timeout', reread: 'unchanged_then_moved', headSeq: 6 });
    expect(client.knownHeadSeq('a1')).toBe(5);
  });

  it('head unchanged once, then the second re-read fails: uncertain', async () => {
    const core = new FakeCore().on('arrangement.getDoc', doc(5), doc(5), { ok: false, error: 'gone' }).on('arrangement.redo', timeout);
    const r = await clientOf(core).redo('a1');
    expect(r.fate).toEqual({ kind: 'uncertain', baseSeq: 5, cause: 'timeout', reread: 'unchanged_then_failed', headSeq: 5 });
  });

  it('head moved: uncertain; the caller\'s next step goes on the ORIGINAL baseSeq and is refused, never applied twice', async () => {
    const core = new FakeCore()
      .on('arrangement.getDoc', doc(5), doc(6))
      .on('arrangement.undo', timeout, { ok: false, error: 'baseSeq 5 is not the head 6', errorCode: SEQ_MISMATCH, details: { seq: 6, reason: 'arrangement' } });
    const client = clientOf(core);
    const r = await client.undo('a1');
    expect(r.fate).toEqual({ kind: 'uncertain', baseSeq: 5, cause: 'timeout', reread: 'moved', headSeq: 6 });
    expect(client.knownHeadSeq('a1')).toBe(5);
    // the user presses Undo again: a NEW undo, on the original head
    const second = await client.undo('a1');
    expect(core.calls[3]).toEqual({ method: 'arrangement.undo', params: { arrangementId: 'a1', baseSeq: 5 } });
    expect(second).toMatchObject({ ok: false, errorCode: SEQ_MISMATCH });
    expect(client.knownHeadSeq('a1')).toBe(6);
  });

  it('retry() of an uncertain step met by SEQ_MISMATCH: already_applied with the core head', async () => {
    const core = new FakeCore()
      .on('arrangement.getDoc', doc(5), doc(6))
      .on('arrangement.applyOps', timeout, { ok: false, error: 'baseSeq 5 is not the head 6', errorCode: SEQ_MISMATCH, details: { seq: 6 } });
    const client = clientOf(core);
    const r = await client.applyOps('a1', [op(1)], { source: 'edit', label: 'Move' });
    const again = await client.retry(r);
    expect(again.fate).toEqual({ kind: 'already_applied', baseSeq: 5, headSeq: 6 });
    const sent = core.calls.filter((c: Call): boolean => c.method === 'arrangement.applyOps');
    expect(sent.map((c: Call) => c.params)).toEqual([
      { arrangementId: 'a1', baseSeq: 5, ops: [op(1)], source: 'edit', label: 'Move' },
      { arrangementId: 'a1', baseSeq: 5, ops: [op(1)], source: 'edit', label: 'Move' },
    ]);
    expect(client.knownHeadSeq('a1')).toBe(6);
  });

  it('a head BELOW baseSeq (a core restart lost a job) is uncertain, not not_applied', async () => {
    const core = new FakeCore().on('arrangement.getDoc', doc(5), doc(4)).on('arrangement.undo', timeout);
    const r = await clientOf(core).undo('a1');
    expect(r.fate).toEqual({ kind: 'uncertain', baseSeq: 5, cause: 'timeout', reread: 'moved', headSeq: 4 });
  });

  it('the re-read fails: uncertain, the head kept at baseSeq', async () => {
    const core = new FakeCore()
      .on('arrangement.getDoc', doc(5), { ok: false, error: 'Request timeout: arrangement.getDoc', errorCode: RPC_TIMEOUT })
      .on('arrangement.redo', timeout);
    const client = clientOf(core);
    const r = await client.redo('a1');
    expect(r.fate).toEqual({ kind: 'uncertain', baseSeq: 5, cause: 'timeout', reread: 'failed' });
    expect(client.knownHeadSeq('a1')).toBe(5);
    expect(core.methods()).toEqual(['arrangement.getDoc', 'arrangement.redo', 'arrangement.getDoc']);
  });

  it('a dropped link (untyped failure) gets a fate too, and keeps the head', async () => {
    const core = new FakeCore()
      .on('arrangement.getDoc', doc(3), doc(4))
      .on('arrangement.redo', { ok: false, error: "socket hang up ('arrangement.redo' was not retried: it may already have been applied)" });
    const client = clientOf(core);
    const r = await client.redo('a1');
    expect(r.fate).toEqual({ kind: 'uncertain', baseSeq: 3, cause: 'link_drop', reread: 'moved', headSeq: 4 });
    expect(r.resend).toBeDefined();
    expect(client.knownHeadSeq('a1')).toBe(3);
  });

  it('every one of the four steps reads its fate the same way (undoRemoteBatch too); none is re-sent by itself', async () => {
    for (const run of [
      (c: ArrangementDocClient) => c.applyOps('a1', [op(0)], { source: 'seed' }),
      (c: ArrangementDocClient) => c.undo('a1'),
      (c: ArrangementDocClient) => c.redo('a1'),
      (c: ArrangementDocClient) => c.undoRemoteBatch('a1', 2),
    ]) {
      const core = new FakeCore()
        .on('arrangement.getDoc', doc(1), doc(1), doc(1))
        .on('arrangement.applyOps', timeout)
        .on('arrangement.undo', timeout)
        .on('arrangement.redo', timeout)
        .on('arrangement.undoRemoteBatch', timeout);
      const r = await run(clientOf(core));
      expect(r.fate?.kind).toBe('not_applied');
      expect(core.calls).toHaveLength(4);
    }
  });

  it('end to end through callMethod: a real RpcTimeoutError reaches the client typed and gets a fate', async () => {
    const eng = new EngineClient();
    let getDocs = 0;
    (eng as unknown as { sendRequest: (m: string, p: unknown, t?: number) => Promise<unknown> }).sendRequest = async (m: string): Promise<unknown> => {
      if (m === 'arrangement.getDoc') {
        getDocs += 1;
        return { jsonrpc: '2.0', id: getDocs, result: { seq: 7, doc: null } };
      }
      throw new RpcTimeoutError(m, ARRANGEMENT_DOC_TIMEOUT_MS);
    };
    const client = new ArrangementDocClient(() => eng, { sleep: async (): Promise<void> => undefined, log: (): void => undefined });
    const r = await client.undo('a1');
    expect(r).toMatchObject({ ok: false, errorCode: RPC_TIMEOUT, fate: { kind: 'not_applied', baseSeq: 7, headSeq: 7 } });
    expect(getDocs).toBe(3);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Obligation 3: ENGINE_BUSY_ARR_APPLY retried, bounded, quiet.
// ---------------------------------------------------------------------------------------------------------------

describe('obligation 3: ENGINE_BUSY_ARR_APPLY and WRITER_BUSY are re-sent with bounded backoff, no toast', () => {
  it('the four names are auto-retried (no "a plugin is loading" toast); getDoc is not', () => {
    for (const m of FOUR) expect(AUTO_RETRIED_ENGINE_METHODS.has(m)).toBe(true);
    expect(AUTO_RETRIED_ENGINE_METHODS.has('arrangement.getDoc')).toBe(false);
    // legacy members unchanged
    for (const m of ['transport.stop', 'deck.stop', 'arrangement.stop', 'track.setMute', 'track.setPan']) {
      expect(AUTO_RETRIED_ENGINE_METHODS.has(m)).toBe(true);
    }
    expect(AUTO_RETRIED_ENGINE_METHODS.has('arrangement.build')).toBe(false);
  });

  it('re-sends the same request (same baseSeq) until it lands', async () => {
    const sleeps: number[] = [];
    const core = new FakeCore().on('arrangement.getDoc', doc(2)).on('arrangement.applyOps', busy, busy, busy, reply(3));
    const r = await clientOf(core, sleeps).applyOps('a1', [op(0)], { source: 'edit' });
    expect(r).toMatchObject({ ok: true, baseSeq: 2, busyRetries: 3 });
    expect(sleeps).toEqual([100, 200, 400]);
    const sent = core.calls.filter((c: Call): boolean => c.method === 'arrangement.applyOps');
    expect(sent.map((c: Call) => c.params.baseSeq)).toEqual([2, 2, 2, 2]);
  });

  it('gives up after the bound with the one refusal', async () => {
    const sleeps: number[] = [];
    const core = new FakeCore().on('arrangement.getDoc', doc(2)).on('arrangement.undo', busy);
    const client = clientOf(core, sleeps);
    const r = await client.undo('a1');
    expect(r).toMatchObject({ ok: false, errorCode: ENGINE_BUSY_ARR_APPLY });
    const total = sleeps.reduce((a: number, b: number): number => a + b, 0);
    expect(total).toBeLessThanOrEqual(20_000);
    expect(sleeps.slice(0, 6)).toEqual([100, 200, 400, 800, 1600, 2000]);
    expect(r.busyRetries).toBe(sleeps.length);
    // nothing ran: the head is kept
    expect(client.knownHeadSeq('a1')).toBe(2);
  });

  it('WRITER_BUSY (the hold, the restore precondition: nothing ran) is re-sent like ENGINE_BUSY_ARR_APPLY (S2)', async () => {
    const sleeps: number[] = [];
    const writerBusy: BridgeResult<never> = { ok: false, error: 'waiting for the package writer; retry', errorCode: WRITER_BUSY, details: { retryable: true } };
    const core = new FakeCore().on('arrangement.getDoc', doc(2)).on('arrangement.applyOps', writerBusy, busy, reply(3));
    const r = await clientOf(core, sleeps).applyOps('a1', [op(0)], { source: 'edit' });
    expect(r).toMatchObject({ ok: true, busyRetries: 2 });
    expect(sleeps).toEqual([100, 200]);
  });

  it('the 20 s bound is wall-clock with the sends counted (S6)', async () => {
    // every busy answer takes the core's held deadline (7.4 s) to come back
    const clock = { t: 0 };
    const sleeps: number[] = [];
    const core = new FakeCore().on('arrangement.getDoc', doc(2)).on('arrangement.undo', (): BridgeResult<never> => {
      clock.t += 7_400;
      return busy;
    });
    const client = clientOf(core, sleeps, clock);
    const r = await client.undo('a1');
    expect(r.errorCode).toBe(ENGINE_BUSY_ARR_APPLY);
    // 0 → 7.4 s answered busy; one re-send fits (7.5 s + 9 s ≤ 20 s); at 14.9 s none does
    expect(r.busyRetries).toBe(1);
    expect(clock.t).toBeLessThanOrEqual(20_000);
  });

  it('a slow step that answered only now still re-sends within the bound, never past it', async () => {
    for (const answerMs of [0, 1_000, 5_000, 9_000]) {
      const clock = { t: 0 };
      const core = new FakeCore().on('arrangement.getDoc', doc(2)).on('arrangement.redo', (): BridgeResult<never> => {
        clock.t += answerMs;
        return busy;
      });
      await clientOf(core, [], clock).redo('a1');
      // the last send may itself take up to a whole step budget
      expect(clock.t).toBeLessThanOrEqual(20_000 + Math.max(0, answerMs - ARRANGEMENT_DOC_TIMEOUT_MS));
    }
  });

  it('the four names suppress the "a plugin is loading" toast through callMethod (forward cover, N1)', async () => {
    const eng = new EngineClient();
    const toasts: string[] = [];
    (eng as unknown as { notifyPluginBusy: (m: string) => void }).notifyPluginBusy = (m: string): void => {
      toasts.push(m);
    };
    (eng as unknown as { sendRequest: (m: string) => Promise<unknown> }).sendRequest = async (): Promise<unknown> => ({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32603, message: 'busy', data: { errorCode: ENGINE_BUSY_PLUGIN_LOADING, retryable: true } },
    });
    for (const m of FOUR) await (eng as unknown as { callMethod: (m: string, p: unknown) => Promise<unknown> }).callMethod(m, {});
    await (eng as unknown as { callMethod: (m: string, p: unknown) => Promise<unknown> }).callMethod('arrangement.getDoc', {});
    expect(toasts).toEqual(['arrangement.getDoc']);
  });

  it('other busy codes are not retried by this client (only the core\'s two)', async () => {
    const sleeps: number[] = [];
    const core = new FakeCore()
      .on('arrangement.getDoc', doc(2))
      .on('arrangement.redo', { ok: false, error: 'busy', errorCode: ENGINE_BUSY_PLUGIN_LOADING, retryable: true });
    const r = await clientOf(core, sleeps).redo('a1');
    expect(r.errorCode).toBe(ENGINE_BUSY_PLUGIN_LOADING);
    expect(sleeps).toEqual([]);
    expect(core.calls).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Obligation 4: remote batches split at 16,384 ops.
// ---------------------------------------------------------------------------------------------------------------

describe('obligation 4: remote batches split at the hard bound', () => {
  it('splitRemoteBatch', () => {
    expect(MAX_ARRANGEMENT_BATCH_OPS).toBe(16_384);
    expect(splitRemoteBatch([])).toEqual([]);
    expect(splitRemoteBatch(ops(16_384)).map((c: Op[]) => c.length)).toEqual([16_384]);
    expect(splitRemoteBatch(ops(16_385)).map((c: Op[]) => c.length)).toEqual([16_384, 1]);
    expect(splitRemoteBatch(ops(40_000)).map((c: Op[]) => c.length)).toEqual([16_384, 16_384, 7_232]);
    expect(splitRemoteBatch([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(() => splitRemoteBatch([1], 0)).toThrow(RangeError);
  });

  it('sends each chunk as source remote on the head the last one left, in order', async () => {
    const core = new FakeCore()
      .on('arrangement.getDoc', doc(20))
      .on('arrangement.applyOps', (p: Record<string, unknown>) => reply(Number(p.baseSeq) + 1, Number(p.baseSeq) + 100, { applied: (p.ops as Op[]).slice(0, 1) }));
    const all = ops(2 * 16_384 + 1);
    const r = await clientOf(core).applyRemote('a1', all, { label: '3 changes from your iPhone', contractVersion: '0.14.0' });
    const sent = core.calls.filter((c: Call): boolean => c.method === 'arrangement.applyOps');
    expect(sent.map((c: Call) => (c.params.ops as Op[]).length)).toEqual([16_384, 16_384, 1]);
    expect(sent.map((c: Call) => c.params.baseSeq)).toEqual([20, 21, 22]);
    expect(sent.every((c: Call): boolean => c.params.source === 'remote' && c.params.contractVersion === '0.14.0')).toBe(true);
    // B1: each chunk its own label, so the core's once-only rule ("Undo <label>") lets each be reverted
    expect(sent.map((c: Call) => c.params.label)).toEqual([
      '3 changes from your iPhone (part 1 of 3)',
      '3 changes from your iPhone (part 2 of 3)',
      '3 changes from your iPhone (part 3 of 3)',
    ]);
    expect((sent[1].params.ops as Op[])[0]).toEqual(all[16_384]);
    expect(r).toMatchObject({ ok: true, chunkCount: 3, consumedOps: all.length, seqs: [120, 121, 122] });
    expect(r.applied).toHaveLength(3);
  });

  it('a batch at the bound is one request; an empty one sends nothing', async () => {
    const core = new FakeCore().on('arrangement.getDoc', doc(0)).on('arrangement.applyOps', reply(1));
    const client = clientOf(core);
    expect((await client.applyRemote('a1', ops(16_384))).chunkCount).toBe(1);
    expect((await client.applyRemote('a1', [])).chunkCount).toBe(0);
    expect(core.methods()).toEqual(['arrangement.getDoc', 'arrangement.applyOps']);
  });

  it('stops at the first failed chunk', async () => {
    const core = new FakeCore()
      .on('arrangement.getDoc', doc(0))
      .on('arrangement.applyOps', reply(1), { ok: false, error: 'read only', errorCode: 'READ_ONLY' }, reply(9));
    const r = await clientOf(core).applyRemote('a1', ops(3 * 16_384));
    expect(r).toMatchObject({ ok: false, chunkCount: 3, errorCode: 'READ_ONLY', seqs: [1], consumedOps: 16_384 });
    expect(r.chunks).toHaveLength(2);
    expect(core.methods().filter((m: string): boolean => m === 'arrangement.applyOps')).toHaveLength(2);
  });

  it('remoteChunkLabel: one chunk keeps its label; a split one numbers every part', () => {
    expect(remoteChunkLabel('2 changes from your iPhone', 1, 1)).toBe('2 changes from your iPhone');
    expect(remoteChunkLabel(undefined, 1, 1)).toBeUndefined();
    expect(remoteChunkLabel('X', 2, 3)).toBe('X (part 2 of 3)');
    expect(remoteChunkLabel(undefined, 1, 2)).toBe('Changes from another device (part 1 of 2)');
  });

  it('an unsplit batch keeps its label unchanged and sends no label when given none', async () => {
    const core = new FakeCore().on('arrangement.getDoc', doc(0)).on('arrangement.applyOps', reply(1));
    const client = clientOf(core);
    await client.applyRemote('a1', ops(3), { label: '3 changes from your iPhone' });
    await client.applyRemote('a1', ops(3));
    const sent = core.calls.filter((c: Call): boolean => c.method === 'arrangement.applyOps');
    expect(sent[0].params.label).toBe('3 changes from your iPhone');
    expect('label' in sent[1].params).toBe(false);
  });

  it('S3: a partial batch reports consumedOps; a resume skips the committed chunks and keeps the numbering', async () => {
    const core = new FakeCore()
      .on('arrangement.getDoc', doc(0), doc(1), doc(1))
      .on('arrangement.applyOps', reply(1), timeout, reply(2), reply(3));
    const all = ops(3 * 16_384);
    const client = clientOf(core);
    const first = await client.applyRemote('a1', all, { label: 'L' });
    expect(first).toMatchObject({ ok: false, consumedOps: 16_384, seqs: [1], errorCode: RPC_TIMEOUT });
    const failed = first.chunks[first.chunks.length - 1];
    expect(failed.fate?.kind).toBe('not_applied');
    // retry the uncertain chunk first (same baseSeq, same label), then resume past it
    const again = await client.retry(failed);
    expect(again.ok).toBe(true);
    const rest = await client.applyRemote('a1', all, { label: 'L', resume: { consumedOps: first.consumedOps + 16_384 } });
    expect(rest).toMatchObject({ ok: true, consumedOps: all.length, chunkCount: 3, seqs: [3] });
    const sent = core.calls.filter((c: Call): boolean => c.method === 'arrangement.applyOps');
    expect(sent.map((c: Call) => [c.params.label, c.params.baseSeq])).toEqual([
      ['L (part 1 of 3)', 0],
      ['L (part 2 of 3)', 1],
      ['L (part 2 of 3)', 1],
      ['L (part 3 of 3)', 2],
    ]);
    await expect(client.applyRemote('a1', all, { resume: { consumedOps: 5 } })).rejects.toThrow(RangeError);
  });

  it('B1: undoRemoteBatches reverts every chunk of a split batch, newest first', async () => {
    const core = new FakeCore()
      .on('arrangement.getDoc', doc(10))
      .on('arrangement.undoRemoteBatch', (p: Record<string, unknown>) => reply(Number(p.baseSeq) + 1, Number(p.baseSeq) + 1, { stepped: true, keptRemote: 1 }));
    const r = await clientOf(core).undoRemoteBatches('a1', [7, null, 8, 9]);
    expect(r).toMatchObject({ ok: true, keptRemote: 3 });
    expect(core.calls.filter((c: Call): boolean => c.method === 'arrangement.undoRemoteBatch').map((c: Call) => [c.params.seq, c.params.baseSeq])).toEqual([
      [9, 10],
      [8, 11],
      [7, 12],
    ]);
  });

  it('undoRemoteBatches stops at the first failure', async () => {
    const core = new FakeCore()
      .on('arrangement.getDoc', doc(10))
      .on('arrangement.undoRemoteBatch', reply(11), { ok: false, error: 'read only', errorCode: 'READ_ONLY' }, reply(12));
    const r = await clientOf(core).undoRemoteBatches('a1', [1, 2, 3]);
    expect(r.ok).toBe(false);
    expect(r.results).toHaveLength(2);
  });

  it('edit and seed batches are never split (one action = one undo step; the core bounds them)', async () => {
    const core = new FakeCore().on('arrangement.getDoc', doc(0)).on('arrangement.applyOps', reply(1));
    const client = clientOf(core);
    await client.applyOps('a1', ops(20_000), { source: 'seed' });
    const sent = core.calls.filter((c: Call): boolean => c.method === 'arrangement.applyOps');
    expect(sent).toHaveLength(1);
    expect((sent[0].params.ops as Op[]).length).toBe(20_000);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Legacy: the C++ engine.
// ---------------------------------------------------------------------------------------------------------------

describe('legacy (C++ engine): behaviour unchanged', () => {
  it('METHOD_NOT_FOUND: one request per call, no mutation sent, no retry, no re-read, no sleep', async () => {
    const sleeps: number[] = [];
    const core = new FakeCore(); // answers METHOD_NOT_FOUND to everything, as the C++ engine does
    const client = clientOf(core, sleeps);
    for (const r of [
      await client.applyOps('a1', [op(0)], { source: 'edit' }),
      await client.undo('a1'),
      await client.redo('a1'),
      await client.undoRemoteBatch('a1'),
    ]) {
      expect(r).toMatchObject({ ok: false, errorCode: METHOD_NOT_FOUND });
      expect(r.fate).toBeUndefined();
    }
    const remote = await client.applyRemote('a1', ops(16_385));
    expect(remote).toMatchObject({ ok: false, errorCode: METHOD_NOT_FOUND, chunkCount: 2 });
    expect(core.methods()).toEqual(Array(5).fill('arrangement.getDoc'));
    expect(sleeps).toEqual([]);
  });

  it('a mutation answering METHOD_NOT_FOUND (a getDoc that worked) is returned once, head kept', async () => {
    const core = new FakeCore().on('arrangement.getDoc', doc(1));
    const client = clientOf(core);
    const r = await client.undo('a1');
    expect(r).toMatchObject({ ok: false, errorCode: METHOD_NOT_FOUND, baseSeq: 1 });
    expect(core.methods()).toEqual(['arrangement.getDoc', 'arrangement.undo']);
    expect(client.knownHeadSeq('a1')).toBe(1);
  });

  it('an engine that ignores baseSeq and sends no headSeq: the client never takes seq for the head', async () => {
    const core = new FakeCore()
      .on('arrangement.getDoc', doc(1), doc(2))
      .on('arrangement.undo', { ok: true, data: { seq: 77, applied: [], dropped: [] } });
    const client = clientOf(core);
    await client.undo('a1');
    expect(client.knownHeadSeq('a1')).toBeUndefined();
    await client.undo('a1');
    expect(core.calls.map((c: Call) => [c.method, c.params.baseSeq])).toEqual([
      ['arrangement.getDoc', undefined],
      ['arrangement.undo', 1],
      ['arrangement.getDoc', undefined],
      ['arrangement.undo', 2],
    ]);
  });

  it('a getDoc reply without a seq is a shape failure, not a head', async () => {
    const core = new FakeCore().on('arrangement.getDoc', { ok: true, data: { doc: null } });
    const client = clientOf(core);
    const r = await client.redo('a1');
    expect(r).toMatchObject({ ok: false, errorCode: 'REPLY_SHAPE' });
    expect(core.methods()).toEqual(['arrangement.getDoc']);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// S4: one client per engine connection; heads reset on an engine swap or a project session change.
// ---------------------------------------------------------------------------------------------------------------

describe('S4: heads belong to one engine connection and one project session', () => {
  it('a new engine instance (a restart / reconnect) starts with no heads', async () => {
    const first = new FakeCore().on('arrangement.getDoc', doc(5)).on('arrangement.undo', reply(6));
    const second = new FakeCore().on('arrangement.getDoc', doc(0)).on('arrangement.undo', reply(1));
    let current: FakeCore = first;
    const client = new ArrangementDocClient(() => current, { log: (): void => undefined });
    await client.undo('a1');
    expect(client.knownHeadSeq('a1')).toBe(6);
    current = second;
    expect(client.knownHeadSeq('a1')).toBeUndefined();
    await client.undo('a1');
    expect(second.calls.map((c: Call) => [c.method, c.params.baseSeq])).toEqual([
      ['arrangement.getDoc', undefined],
      ['arrangement.undo', 0],
    ]);
  });

  it('noteArrangementSessionChanged (project open / close / switch) clears every client\'s heads', async () => {
    const core = new FakeCore().on('arrangement.getDoc', doc(5)).on('arrangement.redo', reply(6));
    const client = clientOf(core);
    await client.redo('a1');
    expect(client.knownHeadSeq('a1')).toBe(6);
    noteArrangementSessionChanged();
    expect(client.knownHeadSeq('a1')).toBeUndefined();
    await client.redo('a1');
    expect(core.methods()).toEqual(['arrangement.getDoc', 'arrangement.redo', 'arrangement.getDoc', 'arrangement.redo']);
  });

  it('arrangementDocClientOf: one client per engine instance', () => {
    const a = new FakeCore();
    const b = new FakeCore();
    expect(arrangementDocClientOf(a)).toBe(arrangementDocClientOf(a));
    expect(arrangementDocClientOf(a)).not.toBe(arrangementDocClientOf(b));
  });
});
