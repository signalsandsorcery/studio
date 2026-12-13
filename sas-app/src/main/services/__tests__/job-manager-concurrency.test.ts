/**
 * JobManager under CONCURRENT jobs and MULTIPLE waiters.
 *
 * The existing job-manager suite covers the dependency DAG single-threaded;
 * nothing exercised N jobs in flight at once, several waitForCompletion
 * callers on one job, or waiter-timeout isolation — the exact shapes the
 * async-status API (`/api/v1/jobs/:id/wait`) produces in production.
 * Deterministic: workflows are driven by manually-resolved deferreds.
 */

import { describe, it, expect, beforeEach } from '@jest/globals';
import { JobManager } from '../job-manager';

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('JobManager concurrency', () => {
  let jm: JobManager;

  beforeEach(() => {
    jm = new JobManager();
  });

  it('runs N jobs in flight at once, each completing independently', async () => {
    const gates = [deferred(), deferred(), deferred()];
    const ids = gates.map((gate, i) => {
      const id = jm.createJob(`op-${i}`);
      jm.enqueueWorkflow(id, async () => {
        jm.updateProgress(id, 10);
        await gate.promise;
        jm.complete(id, { changes: { index: i } });
      });
      return id;
    });
    await settle();
    expect(ids.map((id) => jm.getJob(id)?.status)).toEqual(['running', 'running', 'running']);

    // Complete in REVERSE order — each job's terminal state is its own.
    const waiters = ids.map((id) => jm.waitForCompletion(id));
    for (const gate of [...gates].reverse()) gate.resolve();
    const states = await Promise.all(waiters);

    states.forEach((state, i) => {
      expect(state.status).toBe('completed');
      expect(state.result).toEqual({ changes: { index: i } });
    });
  });

  it('resolves every one of several waiters on the same job with the same terminal state', async () => {
    const id = jm.createJob('multi-waiter');
    const waiters = [jm.waitForCompletion(id), jm.waitForCompletion(id), jm.waitForCompletion(id)];

    jm.complete(id, { done: true });
    const states = await Promise.all(waiters);

    for (const state of states) {
      expect(state.status).toBe('completed');
      expect(state.result).toEqual({ done: true });
    }
  });

  it("a waiter's timeout rejects only itself — surviving waiters still resolve", async () => {
    const id = jm.createJob('slow-op');

    const impatient = jm.waitForCompletion(id, 10);
    const patient = jm.waitForCompletion(id, 60_000);

    await expect(impatient).rejects.toThrow(/timed out/);

    jm.complete(id, { late: true });
    const state = await patient;
    expect(state.status).toBe('completed');
    expect(state.result).toEqual({ late: true });
  });

  it('resolves a waiter immediately when the job is already terminal', async () => {
    const id = jm.createJob('already-done');
    jm.complete(id, { r: 1 });
    const state = await jm.waitForCompletion(id);
    expect(state.status).toBe('completed');
  });

  it('diamond dependency: D runs only after BOTH B and C complete, with both results resolved', async () => {
    const a = jm.createJob('A');
    const b = jm.createJob({ operation: 'B', dependsOn: [a] });
    const c = jm.createJob({ operation: 'C', dependsOn: [a] });
    const d = jm.createJob({ operation: 'D', dependsOn: [b, c] });

    const ran: string[] = [];
    let dDeps: Record<string, Record<string, unknown>> = {};
    jm.enqueueWorkflow(b, async () => {
      ran.push('B');
      jm.complete(b, { changes: { from: 'B' } });
    });
    jm.enqueueWorkflow(c, async () => {
      ran.push('C');
      jm.complete(c, { changes: { from: 'C' } });
    });
    jm.enqueueWorkflow(d, async (deps) => {
      ran.push('D');
      dDeps = deps;
      jm.complete(d, { changes: { from: 'D' } });
    });

    expect(ran).toEqual([]); // nothing runs until A completes
    jm.complete(a, { changes: { from: 'A' } });
    await settle();

    expect(ran.slice(0, 2).sort()).toEqual(['B', 'C']);
    expect(ran[2]).toBe('D');
    expect(dDeps).toEqual({ [b]: { from: 'B' }, [c]: { from: 'C' } });
    expect((await jm.waitForCompletion(d)).status).toBe('completed');
  });

  it('cascade-fails queued dependents when a dependency fails, and clears their workflows', async () => {
    const dep = jm.createJob('dep');
    const child1 = jm.createJob({ operation: 'child1', dependsOn: [dep] });
    const child2 = jm.createJob({ operation: 'child2', dependsOn: [dep] });

    let childRan = false;
    jm.enqueueWorkflow(child1, async () => {
      childRan = true;
    });
    jm.enqueueWorkflow(child2, async () => {
      childRan = true;
    });

    jm.fail(dep, 'engine exploded');
    await settle();

    expect(childRan).toBe(false);
    for (const id of [child1, child2]) {
      const job = jm.getJob(id);
      expect(job?.status).toBe('failed');
      expect(job?.error).toContain('Cascade fail');
      expect(job?.error).toContain('engine exploded');
    }
  });

  it('cancel of a dependency cascade-fails its dependents', async () => {
    const dep = jm.createJob('dep');
    const child = jm.createJob({ operation: 'child', dependsOn: [dep] });
    jm.enqueueWorkflow(child, async () => {
      jm.complete(child);
    });

    expect(jm.cancel(dep)).toBe(true);
    await settle();

    const job = jm.getJob(child);
    expect(job?.status).toBe('failed');
    expect(job?.error).toContain('cancelled');
  });

  it('cleanup() drops aged terminal jobs without disturbing live ones or resolved waiters', async () => {
    const oldId = jm.createJob('old');
    jm.complete(oldId, { r: 'old' });
    const resolvedWaiter = await jm.waitForCompletion(oldId);

    const liveId = jm.createJob('live');

    // Age the completed job past the cutoff, then sweep.
    const oldJob = jm.getJob(oldId);
    oldJob!.completedAt = new Date(Date.now() - 7_200_000).toISOString();
    jm.cleanup(3_600_000);

    expect(jm.getJob(oldId)).toBeUndefined();
    expect(jm.getJob(liveId)?.status).toBe('queued');
    // The already-resolved waiter's state object is untouched by the sweep.
    expect(resolvedWaiter.result).toEqual({ r: 'old' });
  });

  it('a throwing listener does not break sibling listeners or the emitting call', async () => {
    const seen: string[] = [];
    jm.addListener(() => {
      throw new Error('bad listener');
    });
    jm.addListener((job) => {
      seen.push(job.status);
    });

    const id = jm.createJob('op');
    jm.updateProgress(id, 50);
    jm.complete(id);

    expect(seen).toEqual(['queued', 'running', 'completed']);
  });

  it('a throwing workflow fails its job instead of unhandled-rejecting', async () => {
    const id = jm.createJob('boom');
    jm.enqueueWorkflow(id, async () => {
      throw new Error('workflow blew up');
    });
    const state = await jm.waitForCompletion(id);
    expect(state.status).toBe('failed');
    expect(state.error).toBe('workflow blew up');
  });
});
