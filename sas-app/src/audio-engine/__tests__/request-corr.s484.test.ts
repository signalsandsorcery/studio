/**
 * @jest-environment node
 */
/**
 * S-484 (ADR 0011 D7, the 0001 amendment): a request carries a top-level `corr` (the call's intent id, else its
 * agent run) to a port the manager spawned the engine core on. A request to an unknown port carries none; a value
 * outside the grammar is never sent; outside any intent there is no `corr`.
 */
import { EngineClientCore } from '../engine-client-core';
import { CORE_PROFILE, setActiveEngineProfile } from '../../main/services/engine-profile';
import { __resetEnginePeerKindsForTesting, clearEnginePeerKind, noteEnginePeerKind } from '../engine-peer-kind';
import { executeContextStorage, type ExecuteAsyncContext } from '../../main/services/execute-context';
import type { Actor } from '../../shared/types/actor';

interface Internals {
  socket: unknown;
  connected: boolean;
  enqueueWrite: (id: number, data: string) => Promise<void>;
  pendingRequests: Map<number, { resolve: (r: unknown) => void }>;
  sendRequest: (m: string, p: Record<string, unknown>) => Promise<unknown>;
}

function harness(): { eng: Internals; written: string[] } {
  const eng = new EngineClientCore({ enginePort: 1 } as never) as unknown as Internals;
  const written: string[] = [];
  eng.socket = {};
  eng.connected = true;
  // The write queue takes the request id beside the bytes (so a queued write can be dropped by id).
  eng.enqueueWrite = async (_id: number, data: string): Promise<void> => {
    written.push(data);
    const req = JSON.parse(data) as { id: number };
    setTimeout(() => eng.pendingRequests.get(req.id)?.resolve({ jsonrpc: '2.0', id: req.id, result: {} }), 0);
  };
  return { eng, written };
}

const agent: Actor = { participantId: 'door:x', kind: 'agent', surface: 'http', verified: true, runId: 'run.42' };
function ctx(intentId: string, actor: Actor = agent): ExecuteAsyncContext {
  return { provenance: 'agent' as ExecuteAsyncContext['provenance'], actor, intentId };
}

afterEach(() => {
  setActiveEngineProfile(CORE_PROFILE);
  __resetEnginePeerKindsForTesting();
});

describe('S-484 corr on the wire', () => {
  it('an unknown port (no core noted): never a corr, the plain request bytes', async () => {
    const { eng, written } = harness();
    await executeContextStorage.run(ctx('3f2a1c9e-1111-4222-8333-944455556666'), () => eng.sendRequest('track.add', { a: 1 }));
    expect(written).toEqual(['{"jsonrpc":"2.0","id":1,"method":"track.add","params":{"a":1}}\n']);
  });

  it('the core: the intent id as a top-level member, outside params', async () => {
    noteEnginePeerKind(1, 'core');
    const { eng, written } = harness();
    await executeContextStorage.run(ctx('3f2a1c9e-1111-4222-8333-944455556666'), () => eng.sendRequest('track.add', { a: 1 }));
    expect(JSON.parse(written[0] ?? '{}')).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'track.add',
      params: { a: 1 },
      corr: '3f2a1c9e-1111-4222-8333-944455556666',
    });
  });

  it('the core: a malformed intent id falls back to the run id; neither valid → no corr; no intent → no corr', async () => {
    noteEnginePeerKind(1, 'core');
    const { eng, written } = harness();
    await executeContextStorage.run(ctx('has a space'), () => eng.sendRequest('m', {}));
    await executeContextStorage.run(ctx('has a space', { ...agent, runId: 'x'.repeat(65) }), () => eng.sendRequest('m', {}));
    await eng.sendRequest('m', {});
    const sent = written.map((w) => JSON.parse(w) as { corr?: string });
    expect(sent.map((s) => s.corr)).toEqual(['run.42', undefined, undefined]);
    expect(written[2]).toBe('{"jsonrpc":"2.0","id":3,"method":"m","params":{}}\n');
  });

  it('NIT 1: keyed off the process on the client\'s port, not the process-wide profile', async () => {
    const { eng, written } = harness();
    const run = (): Promise<unknown> => executeContextStorage.run(ctx('abc-1'), () => eng.sendRequest('m', {}));
    // the profile says core, but no core was spawned on this client's port
    setActiveEngineProfile(CORE_PROFILE);
    await run();
    // the core on another port: not this client's
    noteEnginePeerKind(2, 'core');
    await run();
    // this port's core exited: unknown is never the core
    const t = noteEnginePeerKind(1, 'core');
    await run();
    clearEnginePeerKind(1, t);
    await run();
    expect(written.map((w) => (JSON.parse(w) as { corr?: string }).corr)).toEqual([undefined, undefined, 'abc-1', undefined]);
  });
});
