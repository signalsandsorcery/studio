/**
 * `createInFlightDeduper` — regression test for the duplicate-regenerate
 * IPC fix.
 *
 * Background: a fast double-click of the transition Regenerate button used
 * to fire two `transition:regenerate` IPC calls before React could re-paint
 * the disable. The first call acquired the singleton render lock and
 * started running; the second hit `withLock`, threw
 * `ConcurrentTransitionRenderError`, and surfaced a confusing
 * "Render in progress (just started)" toast for a render the user had just
 * kicked off.
 *
 * The fix coalesces concurrent same-key callers via this deduper so the
 * duplicate awaits the original promise instead of stacking up against the
 * lock. Followers receive the same result with `deduped: true` so the
 * caller can distinguish them.
 */

import { describe, it, expect, jest } from '@jest/globals';
import { createInFlightDeduper } from '../in-flight-dedup';

interface TestResult {
  success: boolean;
  value?: number;
  error?: string;
  deduped?: true;
}

describe('createInFlightDeduper', () => {
  it('runs compute exactly once when called twice for the same key concurrently', async () => {
    const deduper = createInFlightDeduper<TestResult>('deduped');
    const compute = jest.fn(async (): Promise<TestResult> => {
      await new Promise((r) => setTimeout(r, 20));
      return { success: true, value: 42 };
    });

    const [a, b] = await Promise.all([
      deduper.run('key-1', compute),
      deduper.run('key-1', compute),
    ]);

    expect(compute).toHaveBeenCalledTimes(1);
    // Originator gets the raw result; follower gets it with deduped: true.
    expect(a).toEqual({ success: true, value: 42 });
    expect(b).toEqual({ success: true, value: 42, deduped: true });
  });

  it('does NOT share work across different keys', async () => {
    const deduper = createInFlightDeduper<TestResult>('deduped');
    const compute = jest.fn(async (key: string): Promise<TestResult> => {
      await new Promise((r) => setTimeout(r, 10));
      return { success: true, value: key === 'a' ? 1 : 2 };
    });

    const [a, b] = await Promise.all([
      deduper.run('a', () => compute('a')),
      deduper.run('b', () => compute('b')),
    ]);

    expect(compute).toHaveBeenCalledTimes(2);
    expect(a.value).toBe(1);
    expect(b.value).toBe(2);
    expect(a.deduped).toBeUndefined();
    expect(b.deduped).toBeUndefined();
  });

  it('removes the entry on settle so subsequent calls run fresh (success path)', async () => {
    const deduper = createInFlightDeduper<TestResult>('deduped');
    const compute = jest.fn(async (): Promise<TestResult> => ({ success: true, value: 1 }));

    const first = await deduper.run('k', compute);
    expect(first.deduped).toBeUndefined();
    expect(deduper.hasInFlight('k')).toBe(false);

    const second = await deduper.run('k', compute);
    expect(second.deduped).toBeUndefined();
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it('removes the entry on settle so subsequent calls run fresh (failure path)', async () => {
    const deduper = createInFlightDeduper<TestResult>('deduped');
    const compute = jest.fn(async (): Promise<TestResult> => {
      throw new Error('boom');
    });

    await expect(deduper.run('k', compute)).rejects.toThrow('boom');
    expect(deduper.hasInFlight('k')).toBe(false);

    // Subsequent call must be allowed to retry (entry was cleared even
    // though the prior promise rejected).
    await expect(deduper.run('k', compute)).rejects.toThrow('boom');
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it('propagates rejection identically to all concurrent waiters', async () => {
    const deduper = createInFlightDeduper<TestResult>('deduped');
    const err = new Error('shared failure');
    const compute = jest.fn(async (): Promise<TestResult> => {
      await new Promise((r) => setTimeout(r, 10));
      throw err;
    });

    const results = await Promise.allSettled([
      deduper.run('k', compute),
      deduper.run('k', compute),
      deduper.run('k', compute),
    ]);

    expect(compute).toHaveBeenCalledTimes(1);
    for (const r of results) {
      expect(r.status).toBe('rejected');
      if (r.status === 'rejected') {
        expect(r.reason).toBe(err);
      }
    }
  });

  it('hasInFlight reflects current state', async () => {
    const deduper = createInFlightDeduper<TestResult>('deduped');
    expect(deduper.hasInFlight('k')).toBe(false);
    expect(deduper.size()).toBe(0);

    let resolveCompute!: (value: TestResult) => void;
    const promise = deduper.run('k', () => new Promise<TestResult>((r) => { resolveCompute = r; }));

    expect(deduper.hasInFlight('k')).toBe(true);
    expect(deduper.size()).toBe(1);

    resolveCompute({ success: true, value: 99 });
    await promise;

    expect(deduper.hasInFlight('k')).toBe(false);
    expect(deduper.size()).toBe(0);
  });

  it('regression: simulates the duplicate-click scenario for transition:regenerate', async () => {
    // Mimic the IPC handler shape: an expensive operation that takes ~30ms
    // (stand-in for fill-synthesis + LLM + render). Two simultaneous
    // "clicks" must result in ONE pipeline invocation, both callers get
    // the same result, and the second is flagged deduped.
    const deduper = createInFlightDeduper<TestResult>('deduped');
    let pipelineRuns = 0;
    const runPipeline = async (): Promise<TestResult> => {
      pipelineRuns += 1;
      await new Promise((r) => setTimeout(r, 30));
      return { success: true, value: 1 };
    };

    const transitionId = '61351787-a188-4fa8-b8d0-3ec31627dbdb';
    const click1 = deduper.run(transitionId, runPipeline);
    // The second click lands ~5ms later, well before the first completes.
    await new Promise((r) => setTimeout(r, 5));
    const click2 = deduper.run(transitionId, runPipeline);

    const [r1, r2] = await Promise.all([click1, click2]);

    expect(pipelineRuns).toBe(1);
    expect(r1.success).toBe(true);
    expect(r1.deduped).toBeUndefined();
    expect(r2.success).toBe(true);
    expect(r2.deduped).toBe(true);
  });
});
