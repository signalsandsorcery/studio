/**
 * TCP write-queue backpressure + reconnect-with-pending coverage for
 * EngineClientCore — the socket-layer mechanics coalesced-read.test.ts
 * deliberately bypasses.
 *
 * Harness: 'net' is mocked with a scriptable FakeSocket (EventEmitter).
 * write() return values are scripted per call and 'drain'/'data' are emitted
 * manually, so pause/flush/ordering assertions are fully deterministic. The
 * reconnect tests ride the real fixed 1s reconnect delay in callMethod — a
 * bounded sleep, not a race.
 */

let mockMonitorIdentity: object = {};
jest.mock('../../main/services/audio-engine-manager', () => ({ getAudioEngineManager: () => ({ getProfile: () => ({ kind: 'core' }), getIdentity: () => mockMonitorIdentity }) }));
import { monitorSession, inMonitorSession } from '../../main/services/master-monitor-session';
import { CAPABILITY_METHODS, capabilitiesFromMethods, setEngineCapabilities, resetEngineCapabilities } from '../../main/services/engine-capabilities';
import { captureCoreOperationGuard, runInCoreOperationGuard } from '../../main/services/core-operation-guard';
import { captureCoreGenerationGuard, runInCoreGenerationGuard } from '../../main/services/core-generation-guard';
import { setCurrentCoreProject } from '../../main/services/core-project-state';
import { coreState } from '../../main/services/__tests__/fixtures/core-s4-fake-core';
import * as trial from '../../main/services/trial-core-guards';
import { EngineClientCore, MAX_REQUEST_BYTES, requestTooLarge } from '../engine-client-core';
import type { BridgeResult } from '../bridge-interface';

jest.mock('net', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { EventEmitter } = jest.requireActual('events') as typeof import('events');

  const state = {
    sockets: [] as FakeSocket[],
    failNextConnect: false,
  };

  class FakeSocket extends EventEmitter {
    public written: string[] = [];
    /** Scripted socket.write() return values; defaults to true when empty. */
    public writeReturns: boolean[] = [];
    /** When set, the next write() throws this error. */
    public throwOnWrite: Error | null = null;
    public destroyed = false;

    connect(_port: number, _host: string, cb: () => void): this {
      // setTimeout(0), not setImmediate — the jsdom test env has no
      // setImmediate global.
      if (state.failNextConnect) {
        state.failNextConnect = false;
        setTimeout(
          () =>
            this.emit('error', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })),
          0,
        );
        return this;
      }
      setTimeout(cb, 0);
      return this;
    }

    write(data: string): boolean {
      if (this.throwOnWrite) {
        const err = this.throwOnWrite;
        this.throwOnWrite = null;
        throw err;
      }
      this.written.push(data);
      return this.writeReturns.length > 0 ? (this.writeReturns.shift() as boolean) : true;
    }

    destroy(): void {
      this.destroyed = true;
    }
  }

  return {
    __state: state,
    Socket: class extends FakeSocket {
      constructor() {
        super();
        state.sockets.push(this);
      }
    },
  };
});

interface FakeSocketHandle {
  written: string[];
  writeReturns: boolean[];
  throwOnWrite: Error | null;
  destroyed: boolean;
  emit(event: string, ...args: unknown[]): boolean;
}

// eslint-disable-next-line @typescript-eslint/no-var-requires
const netState = (require('net') as unknown as {
  __state: { sockets: FakeSocketHandle[]; failNextConnect: boolean };
}).__state;

class TestEngine extends EngineClientCore {
  call<T>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<BridgeResult<T>> {
    return this.callMethod<T>(method, params, 0, timeoutMs);
  }
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function socketAt(index: number): FakeSocketHandle {
  const sock = netState.sockets[index];
  if (!sock) throw new Error(`no fake socket at index ${index} (have ${netState.sockets.length})`);
  return sock;
}

function currentSocket(): FakeSocketHandle {
  return socketAt(netState.sockets.length - 1);
}

/** Parse the JSON-RPC id of the i-th request written to a socket. */
function writtenId(sock: FakeSocketHandle, i: number): number {
  return (JSON.parse(sock.written[i]) as { id: number }).id;
}

function respond(sock: FakeSocketHandle, id: number, result: unknown): void {
  sock.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`));
}

beforeEach(() => {
  netState.sockets.length = 0;
  netState.failNextConnect = false;
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  setCurrentCoreProject(null);
  jest.restoreAllMocks();
});

describe('write-queue backpressure', () => {
  it.each(['recStore.deleteAudio', 'recStore.retireSession'])('discards unsent %s at timeout and preserves live FIFO neighbours', async (method) => {
    const eng = new TestEngine();
    await eng.initialize();
    const sock = currentSocket();
    const sent = () => sock.written.map(line => (JSON.parse(line) as { method: string }).method);
    jest.useFakeTimers();
    try {
      sock.writeReturns = [false];
      const first = eng.call('transport.getState', {}, 500);
      await jest.advanceTimersByTimeAsync(0);
      expect(sent()).toEqual(['transport.getState']);
      respond(sock, writtenId(sock, 0), {});
      expect((await first).ok).toBe(true);
      const before = eng.call('transport.getState', { index: 1 }, 500);
      const settled = jest.fn();
      const expired = eng.call(method, { sid: 'a'.repeat(32) }, 20).then(result => {
        settled(result);
        return result;
      });
      const after = eng.call('transport.getState', { index: 2 }, 500);
      await jest.advanceTimersByTimeAsync(19);
      expect(settled).not.toHaveBeenCalled();
      expect(sock.written).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(await expired).toMatchObject({ ok: false, errorCode: 'RPC_TIMEOUT' });
      sock.emit('drain');
      expect(sent()).toEqual(['transport.getState', 'transport.getState', 'transport.getState']);
      respond(sock, writtenId(sock, 1), { index: 1 });
      respond(sock, writtenId(sock, 2), { index: 2 });
      expect(await before).toMatchObject({ ok: true, data: { index: 1 } });
      expect(await after).toMatchObject({ ok: true, data: { index: 2 } });
      sock.emit('drain');
      await jest.advanceTimersByTimeAsync(501);
      expect(settled).toHaveBeenCalledTimes(1);
      expect(sock.written).toHaveLength(3);
    } finally {
      eng.closeSocket();
      jest.useRealTimers();
    }
  });

  it('releases an expired reservation once before drain and keeps its successor intact', async () => {
    const eng = new TestEngine();
    await eng.initialize();
    const sock = currentSocket();
    const expiredGate = { refused: null, written: jest.fn(), unsent: jest.fn(), replied: jest.fn() };
    const nextGate = { refused: null, written: jest.fn(), unsent: jest.fn(), replied: jest.fn() };
    jest.useFakeTimers();
    try {
      sock.writeReturns = [false];
      const first = eng.call('transport.getState', {}, 500);
      await jest.advanceTimersByTimeAsync(0);
      respond(sock, writtenId(sock, 0), {});
      await first;
      jest.spyOn(trial, 'coreMethodGate').mockReturnValueOnce(expiredGate).mockReturnValueOnce(nextGate);
      const expired = eng.call('transport.getState', { n: 1 }, 20);
      await jest.advanceTimersByTimeAsync(20);
      expect((await expired).ok).toBe(false);
      expect(expiredGate.unsent).toHaveBeenCalledTimes(1);
      expect(expiredGate.written).not.toHaveBeenCalled();
      const next = eng.call('transport.getState', { n: 2 }, 500);
      await jest.advanceTimersByTimeAsync(0);
      sock.emit('drain');
      await jest.advanceTimersByTimeAsync(0);
      expect(sock.written).toHaveLength(2);
      expect(nextGate.written).toHaveBeenCalledTimes(1);
      respond(sock, writtenId(sock, 1), {});
      expect((await next).ok).toBe(true);
      expect(nextGate.unsent).not.toHaveBeenCalled();
      expect(expiredGate.unsent).toHaveBeenCalledTimes(1);
      expect(expiredGate.written).not.toHaveBeenCalled();
    } finally {
      eng.closeSocket();
      jest.useRealTimers();
    }
  });

  it('never resends an already accepted write after a timeout and late drain', async () => {
    const eng = new TestEngine();
    await eng.initialize();
    const sock = currentSocket();
    sock.writeReturns = [false];
    const result = await eng.call('recStore.deleteAudio', { sid: 'a'.repeat(32) }, 20);
    expect(result).toMatchObject({ ok: false, errorCode: 'RPC_TIMEOUT' });
    expect(sock.written).toHaveLength(1);
    sock.emit('drain');
    expect(sock.written).toHaveLength(1);
    eng.closeSocket();
  });

  it('pauses on write()=false, queues subsequent sends, and flushes FIFO on drain — each caller resolved by its own response', async () => {
    const eng = new TestEngine();
    await eng.initialize();
    const sock = currentSocket();

    sock.writeReturns = [false]; // first write lands but reports a full kernel buffer
    const p1 = eng.call<{ n: number }>('transport.getState');
    await settle();
    expect(sock.written).toHaveLength(1);

    const p2 = eng.call<{ n: number }>('transport.getState');
    const p3 = eng.call<{ n: number }>('transport.getState');
    await settle();
    // Paused: nothing else reaches the socket until drain.
    expect(sock.written).toHaveLength(1);

    sock.emit('drain');
    await settle();
    expect(sock.written).toHaveLength(3);

    // FIFO: ids on the wire are strictly ascending.
    const ids = [0, 1, 2].map((i) => writtenId(sock, i));
    expect([...ids].sort((a, b) => a - b)).toEqual(ids);

    // Respond OUT of order — each caller still gets its own payload.
    respond(sock, ids[2], { n: 3 });
    respond(sock, ids[0], { n: 1 });
    respond(sock, ids[1], { n: 2 });

    await expect(p1).resolves.toEqual({ ok: true, data: { n: 1 } });
    await expect(p2).resolves.toEqual({ ok: true, data: { n: 2 } });
    await expect(p3).resolves.toEqual({ ok: true, data: { n: 3 } });
  });

  it('re-pauses mid-flush when a queued write also reports a full buffer, preserving order', async () => {
    const eng = new TestEngine();
    await eng.initialize();
    const sock = currentSocket();

    sock.writeReturns = [false, true, false]; // p1 pauses; flush writes p2 (ok) then p3 (re-pause)
    const promises = [
      eng.call<{ n: number }>('transport.getState'),
      eng.call<{ n: number }>('transport.getState'),
      eng.call<{ n: number }>('transport.getState'),
      eng.call<{ n: number }>('transport.getState'),
    ];
    await settle();
    expect(sock.written).toHaveLength(1);

    sock.emit('drain');
    await settle();
    // p2 and p3 flushed; p3's false re-paused the queue, so p4 is still parked.
    expect(sock.written).toHaveLength(3);

    sock.emit('drain');
    await settle();
    expect(sock.written).toHaveLength(4);

    const ids = [0, 1, 2, 3].map((i) => writtenId(sock, i));
    expect([...ids].sort((a, b) => a - b)).toEqual(ids); // order preserved end-to-end

    ids.forEach((id, i) => respond(sock, id, { n: i }));
    const results = await Promise.all(promises);
    results.forEach((r, i) => expect(r).toEqual({ ok: true, data: { n: i } }));
  });

  it('rejects every queued write exactly once when the socket closes, without touching in-flight requests', async () => {
    const eng = new TestEngine();
    await eng.initialize();
    const sock = currentSocket();

    sock.writeReturns = [false];
    const inFlight = eng.call<{ n: number }>('transport.getState', {}, 150); // written, awaiting response
    await settle();
    const q1 = eng.call<{ n: number }>('transport.getState');
    const q2 = eng.call<{ n: number }>('transport.getState');
    await settle();
    expect(sock.written).toHaveLength(1);

    eng.closeSocket();

    // Queued writes fail fast with the close reason...
    const [r1, r2] = await Promise.all([q1, q2]);
    for (const r of [r1, r2]) {
      expect(r.ok).toBe(false);
      expect(r.error).toContain('Socket closed');
    }
    // ...while the already-written request is left to its own timeout
    // (closeSocket's documented contract).
    const inFlightResult = await inFlight;
    expect(inFlightResult.ok).toBe(false);
    expect(inFlightResult.error).toContain('Request timeout');
  });
});

describe('a request longer than the engine reads', () => {
  it('is refused at once, unsent, and the next call still works', async () => {
    const eng = new TestEngine();
    await eng.initialize();
    const sock = currentSocket();
    const gate = { refused: null, written: jest.fn(), unsent: jest.fn(), replied: jest.fn() };
    jest.spyOn(trial, 'coreMethodGate').mockReturnValueOnce(gate);
    // Without the refusal this call would end in RPC_TIMEOUT: the fake engine never answers it.
    const result = await eng.call('plugin.setRawState', { state: 'A'.repeat(MAX_REQUEST_BYTES) }, 200);
    expect(result).toMatchObject({
      ok: false, errorCode: 'REQUEST_TOO_LARGE', retryable: false,
      error: expect.stringMatching(/too large.*16\.0 MB.*Nothing was changed/), details: { limit: MAX_REQUEST_BYTES },
    });
    expect(sock.written).toHaveLength(0);
    expect(gate.unsent).toHaveBeenCalledTimes(1);
    expect(gate.written).not.toHaveBeenCalled();
    const next = eng.call('transport.getState', {}, 500);
    await settle();
    respond(sock, writtenId(sock, 0), {});
    expect((await next).ok).toBe(true);
    eng.closeSocket();
  });

  it('counts bytes, not letters, and takes a line of exactly the limit', () => {
    expect(requestTooLarge('a'.repeat(MAX_REQUEST_BYTES))).toBeNull();
    expect(requestTooLarge('a'.repeat(MAX_REQUEST_BYTES + 1))).not.toBeNull();
    expect(requestTooLarge('é'.repeat(MAX_REQUEST_BYTES / 2))).toBeNull();
    expect(requestTooLarge('é'.repeat(MAX_REQUEST_BYTES / 2 + 1))).not.toBeNull();
  });
});

describe('reconnect-with-pending classification', () => {
  it('replays a never-sent call after reconnecting (Not connected → safe retry)', async () => {
    const eng = new TestEngine(); // never initialized: first call rejects 'Not connected'
    const p = eng.call<{ ok: boolean }>('track.getList');

    await sleep(1200); // callMethod's fixed 1s reconnect delay, plus margin
    const sock = currentSocket(); // socket created by the auto-reconnect
    expect(sock.written).toHaveLength(1); // the REPLAYED request
    respond(sock, writtenId(sock, 0), { ok: true });

    await expect(p).resolves.toEqual({ ok: true, data: { ok: true } });
  });

  it('reconnects after a maybe-applied failure but does NOT replay a mutation', async () => {
    const eng = new TestEngine();
    await eng.initialize();
    const first = currentSocket();

    first.throwOnWrite = new Error('read ECONNRESET');
    const p = eng.call<{ ok: boolean }>('track.create', { name: 'X' });

    const result = await p; // waits out the 1s reconnect internally
    expect(result.ok).toBe(false);
    expect(result.error).toContain('may already have been applied');

    // The transport WAS healed (a second socket exists) — only the replay was
    // withheld, because replaying a mutation could double-apply it.
    expect(netState.sockets.length).toBe(2);
    expect(currentSocket().written).toHaveLength(0);
  }, 10000);

  it('replays an idempotent READ after the same maybe-applied failure', async () => {
    const eng = new TestEngine();
    await eng.initialize();
    const first = currentSocket();

    first.throwOnWrite = new Error('read ECONNRESET');
    const p = eng.call<{ n: number }>('transport.getState');

    await sleep(1200);
    const second = currentSocket();
    expect(second).not.toBe(first);
    expect(second.written).toHaveLength(1); // read was replayed
    respond(second, writtenId(second, 0), { n: 42 });

    await expect(p).resolves.toEqual({ ok: true, data: { n: 42 } });
  }, 10000);
});


describe.each([
  { label: 'B5', capture: captureCoreGenerationGuard, run: runInCoreGenerationGuard, method: 'intent.submit' },
  { label: 'S-652 goals', capture: () => captureCoreOperationGuard('The project changed while goals were waiting.'), run: runInCoreOperationGuard, method: 'goals.append' },
])('$label original-session guard at the actual socket send', ({ capture, run, method }) => {
  it('refuses a stale backpressure item without blocking an ordinary or fresh guarded item', async () => {
    setCurrentCoreProject(coreState());
    const eng = new TestEngine(); await eng.initialize(); const sock = currentSocket();
    sock.writeReturns = [false];
    const first = eng.call('transport.getState'); await settle();
    const staleGuard = capture();
    const stale = run(staleGuard, () => eng.call(method, { command: 'track.remove', params: { trackId: 'synthetic-old' } }));
    setCurrentCoreProject(coreState({ openedAt: 8 }));
    const ordinary = eng.call('transport.getState');
    const fresh = run(capture(), () => eng.call(method, { command: 'track.remove', params: { trackId: 'synthetic-current' } }));
    await settle(); expect(sock.written).toHaveLength(1);
    // A drain may be delivered in another call's ambient context; only each queued item's guard matters.
    run(staleGuard, () => sock.emit('drain')); await settle();
    expect(sock.written).toHaveLength(3); expect(sock.written.join('')).not.toContain('synthetic-old');
    for (let i = 0; i < 3; i++) respond(sock, writtenId(sock, i), {});
    expect(await stale).toMatchObject({ ok: false, error: expect.stringContaining('project changed') });
    expect((await first).ok).toBe(true); expect((await ordinary).ok).toBe(true); expect((await fresh).ok).toBe(true);
    eng.closeSocket();
  });
  it('refuses stale B5 replay while shared reconnect observers can resync the newly opened project', async () => {
    setCurrentCoreProject(coreState());
    const eng = new TestEngine(); await eng.initialize(); const first = currentSocket();
    const currentReads: Array<Promise<BridgeResult<unknown>>> = [];
    const observer = (): void => { currentReads.push(eng.call('project.snapshot')); };
    EngineClientCore.setLinkObserver(observer);
    const unsubscribe = eng.onLinkHealed(() => { currentReads.push(eng.call('transport.getState')); });
    try {
      first.throwOnWrite = new Error('connect ECONNREFUSED');
      const result = run(capture(), () => eng.call(method, { command: 'track.remove', params: { trackId: 'synthetic-old' } }));
      await settle(); setCurrentCoreProject(coreState({ openedAt: 9 }));
      await sleep(1200); const second = currentSocket(); expect(second).not.toBe(first);
      expect(await result).toMatchObject({ ok: false, error: expect.stringContaining('project changed') });
      expect(first.written).toHaveLength(0); expect(second.written).toHaveLength(2);
      expect(second.written.map(s => (JSON.parse(s) as { method: string }).method)).toEqual(['transport.getState', 'project.snapshot']);
      for (let i = 0; i < 2; i++) respond(second, writtenId(second, i), {});
      expect(await Promise.all(currentReads)).toEqual([{ ok: true, data: {} }, { ok: true, data: {} }]);
    } finally { unsubscribe(); EngineClientCore.clearLinkObserver(observer); eng.closeSocket(); }
  }, 10000);
});


describe('S-653 global monitor engine-session guard at the actual socket', () => {
  const newSession = (): void => { mockMonitorIdentity = {}; setEngineCapabilities(capabilitiesFromMethods({ methods: [...CAPABILITY_METHODS.masterMonitor] })!, mockMonitorIdentity); };
  beforeEach(() => { setCurrentCoreProject(null); newSession(); });
  afterEach(() => { resetEngineCapabilities(); });
  it('refuses a stale queued load but permits ordinary and fresh-session requests', async () => {
    const eng = new TestEngine(); await eng.initialize(); const sock = currentSocket(); sock.writeReturns = [false];
    const first = eng.call('transport.getState'); await settle(); const original = monitorSession()!;
    const stale = inMonitorSession(original, () => eng.call('masterMonitor.loadFx', { pluginId: 'synthetic-old' })).catch((e: unknown) => String(e));
    newSession(); const ordinary = eng.call('transport.getState');
    const fresh = inMonitorSession(monitorSession()!, () => eng.call('masterMonitor.loadFx', { pluginId: 'synthetic-current' }));
    await settle(); sock.emit('drain'); await settle();
    expect(sock.written).toHaveLength(3); expect(sock.written.join('')).not.toContain('synthetic-old');
    for (let i = 0; i < 3; i++) respond(sock, writtenId(sock, i), {});
    expect(await stale).toContain('engine session changed'); expect((await first).ok).toBe(true); expect((await ordinary).ok).toBe(true); expect((await fresh).ok).toBe(true); eng.closeSocket();
  });
  it('shared reconnect recovery clears the monitor constraint while the original retry stays bound', async () => {
    const eng = new TestEngine(); await eng.initialize(); const first = currentSocket();
    const reads: Array<Promise<BridgeResult<unknown>>> = []; const observer = (): void => { reads.push(eng.call('project.snapshot')); };
    EngineClientCore.setLinkObserver(observer);
    try {
      first.throwOnWrite = new Error('connect ECONNREFUSED');
      const stale = inMonitorSession(monitorSession()!, () => eng.call('masterMonitor.loadFx', { pluginId: 'synthetic-old' })).catch((e: unknown) => String(e));
      await settle(); newSession(); await sleep(1200); const second = currentSocket();
      expect(await stale).toContain('engine session changed'); expect(second.written).toHaveLength(1);
      expect(second.written[0]).toContain('project.snapshot'); respond(second, writtenId(second, 0), {});
      expect(await Promise.all(reads)).toEqual([{ ok: true, data: {} }]);
    } finally { EngineClientCore.clearLinkObserver(observer); eng.closeSocket(); }
  }, 10000);
});

it('S-639 cancelled composition queued before first socket write cannot replay during ordinary recovery', async () => {
  const fs = await import('fs'); const os = await import('os'); const path = await import('path');
  const { FakeCoreS504 } = await import('../../main/services/__tests__/fixtures/core-s504-fake-core');
  const { installFakeCoreS6, uninstallFakeCoreS6 } = await import('../../main/services/__tests__/fixtures/core-s6-fake-core');
  const { makeCoreIntentClient, _setCoreIntentClientForTests } = await import('../../main/services/core-intents');
  const { submitCoreIntents } = await import('../../main/services/core-write-context');
  const { observeCoreMutations } = await import('../../main/services/core-mutation-evidence');
  const { IntentInFlightStore, _setIntentInFlightStoreForTests, resumeIntentBatches } = await import('../../main/services/core-intent-inflight');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'composition-socket-'));
  const records = new IntentInFlightStore(path.join(dir, 'outbox.json'));
  _setIntentInFlightStoreForTests(records);
  const fake = installFakeCoreS6(new FakeCoreS504());
  const eng = new TestEngine();
  try {
    await eng.initialize(); const sock = currentSocket(); sock.writeReturns = [false];
    const first = eng.call('transport.getState'); await settle();
    const client = makeCoreIntentClient(async () => ({
      coreIntentSubmit: p => eng.call('intent.submit', p), coreIntentStep: (undo, p) => eng.call(undo ? 'intent.undo' : 'intent.redo', p),
      coreIntentLog: p => eng.call('intent.log', p), coreEntityPutData: p => eng.call('entity.putData', p),
    }));
    _setCoreIntentClientForTests(client);
    let cancelled = false; const session = captureCoreOperationGuard('old composition');
    const check = (): void => { session(); if (cancelled) throw new Error('composition cancelled'); };
    const evidence: unknown[] = []; observeCoreMutations(check, e => evidence.push(e));
    const pending = runInCoreOperationGuard(check, () => submitCoreIntents([
      { command: 'track.rename', params: { trackId: 'old-a', name: 'A' } }, { command: 'track.rename', params: { trackId: 'old-b', name: 'B' } },
    ])).catch(e => String(e));
    await settle(); cancelled = true; const ordinary = eng.call('transport.getState'); sock.emit('drain'); await settle();
    expect(sock.written).toHaveLength(2); expect(sock.written.join('')).not.toContain('old-a');
    respond(sock, writtenId(sock, 0), {}); respond(sock, writtenId(sock, 1), {});
    expect(await pending).toContain('composition cancelled'); await first; await ordinary;
    expect(records.list(String(fake.project.id))).toEqual([]);
    await resumeIntentBatches(); expect(sock.written).toHaveLength(2);
    setCurrentCoreProject(coreState({ openedAt: 100 })); await resumeIntentBatches(); expect(sock.written).toHaveLength(2);
    expect(evidence).toHaveLength(1);
  } finally { eng.closeSocket(); uninstallFakeCoreS6(); _setIntentInFlightStoreForTests(null); fs.rmSync(dir, { recursive: true, force: true }); }
});
