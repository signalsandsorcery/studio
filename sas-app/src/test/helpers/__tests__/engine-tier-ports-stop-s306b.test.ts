/**
 * S-306b — one stuck engine can no longer take a whole engine tier down (10-10: a hung plugin probe kept a
 * suite's engine alive past jest's 30 s afterAll budget, and every later suite refused the busy port 19997):
 * EngineTestClient.stop() sends TERM, then KILL to ITS OWN child after 2 s, and stops waiting
 * STOP_EXIT_BUDGET_MS later even when the child never reports its exit.
 * No engine is spawned here.
 */
import { EventEmitter } from 'events';

import { EngineTestClient, STOP_EXIT_BUDGET_MS } from '../../../__tests__/integration/core/engine-test-client';

describe('EngineTestClient.stop() is bounded', () => {
  type FakeChild = EventEmitter & { pid: number; exitCode: number | null; signalCode: string | null; kill: jest.Mock };

  function fakeChild(): FakeChild {
    const child = new EventEmitter() as FakeChild;
    child.pid = 424_242;
    child.exitCode = null;
    child.signalCode = null;
    child.kill = jest.fn(() => true); // ignores every signal: the hung-probe engine of 10-10
    return child;
  }

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('TERM, then KILL after 2 s, then it stops waiting — on its OWN child only', async () => {
    const client = new EngineTestClient(19_997, true, '/nonexistent/sas-core');
    const child = fakeChild();
    (client as unknown as { process: FakeChild }).process = child;

    let done = false;
    const stopping = client.stop().then(() => {
      done = true;
    });
    expect(child.kill.mock.calls).toEqual([['SIGTERM']]);
    await jest.advanceTimersByTimeAsync(2000);
    expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
    expect(done).toBe(false);
    await jest.advanceTimersByTimeAsync(STOP_EXIT_BUDGET_MS);
    await stopping;
    expect(done).toBe(true);
    // Well inside jest's 30 s afterAll budget.
    expect(2000 + STOP_EXIT_BUDGET_MS).toBeLessThan(30_000);
  });

  it('an engine that exits on TERM is not killed', async () => {
    const client = new EngineTestClient(19_997, true, '/nonexistent/sas-core');
    const child = fakeChild();
    child.kill = jest.fn((signal: string) => {
      if (signal === 'SIGTERM') setTimeout(() => child.emit('exit', 0), 10);
      return true;
    });
    (client as unknown as { process: FakeChild }).process = child;
    const stopping = client.stop();
    await jest.advanceTimersByTimeAsync(20);
    await stopping;
    expect(child.kill.mock.calls).toEqual([['SIGTERM']]);
  });
});
