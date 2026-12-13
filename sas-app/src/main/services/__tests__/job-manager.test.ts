import { JobManager } from '../job-manager';

/** Flush the microtask queue. Used to drive async runWorkflow steps. */
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('JobManager', () => {
  let mgr: JobManager;

  beforeEach(() => {
    mgr = new JobManager();
  });

  it('creates a job and retrieves it', () => {
    const id = mgr.createJob('test-op');
    const job = mgr.getJob(id);
    expect(job).toBeDefined();
    expect(job!.operation).toBe('test-op');
    expect(job!.status).toBe('queued');
  });

  it('supports legacy two-arg createJob(operation, metadata)', () => {
    const id = mgr.createJob('test-op', { projectId: 'p1' });
    expect(mgr.getJob(id)!.metadata).toEqual({ projectId: 'p1' });
  });

  it('supports options-object createJob({ operation, metadata, dependsOn })', () => {
    const a = mgr.createJob({ operation: 'a' });
    const b = mgr.createJob({ operation: 'b', dependsOn: [a], metadata: { sceneId: 's1' } });
    expect(mgr.getJob(b)!.dependsOn).toEqual([a]);
    expect(mgr.getJob(b)!.metadata).toEqual({ sceneId: 's1' });
  });

  it('updates progress', () => {
    const id = mgr.createJob('test-op');
    mgr.updateProgress(id, 50, 'halfway');
    const job = mgr.getJob(id);
    expect(job!.status).toBe('running');
    expect(job!.progress).toBe(50);
    expect(job!.progressMessage).toBe('halfway');
  });

  it('completes a job', () => {
    const id = mgr.createJob('test-op');
    mgr.complete(id, { tracks: 3 });
    const job = mgr.getJob(id);
    expect(job!.status).toBe('completed');
    expect(job!.progress).toBe(100);
    expect(job!.result).toEqual({ tracks: 3 });
    expect(job!.completedAt).toBeDefined();
  });

  it('completeWithNextSteps stores terminalNextSteps and completes', () => {
    const id = mgr.createJob('test-op');
    mgr.completeWithNextSteps(id, { trackId: 't1' }, [
      {
        description: 'Add FX',
        cli: 'sas run dsl_set_track_fx -p trackId=t1',
        mcp: { tool: 'dsl_set_track_fx', args: { trackId: 't1' } },
        priority: 'primary',
      },
    ]);
    const job = mgr.getJob(id);
    expect(job!.status).toBe('completed');
    expect(job!.terminalNextSteps).toHaveLength(1);
    expect(job!.terminalNextSteps![0].mcp?.tool).toBe('dsl_set_track_fx');
  });

  it('fails a job', () => {
    const id = mgr.createJob('test-op');
    mgr.fail(id, 'something broke');
    const job = mgr.getJob(id);
    expect(job!.status).toBe('failed');
    expect(job!.error).toBe('something broke');
  });

  it('cancels a job', () => {
    const id = mgr.createJob('test-op');
    expect(mgr.cancel(id)).toBe(true);
    expect(mgr.getJob(id)!.status).toBe('cancelled');
  });

  it('cannot cancel a completed job', () => {
    const id = mgr.createJob('test-op');
    mgr.complete(id);
    expect(mgr.cancel(id)).toBe(false);
  });

  it('lists jobs with optional filter', () => {
    mgr.createJob('a');
    const id2 = mgr.createJob('b');
    mgr.complete(id2);
    expect(mgr.listJobs().length).toBe(2);
    expect(mgr.listJobs('completed').length).toBe(1);
    expect(mgr.listJobs('queued').length).toBe(1);
  });

  it('waitForCompletion resolves when job completes', async () => {
    const id = mgr.createJob('async-op');
    setTimeout(() => mgr.complete(id, 'done'), 50);
    const result = await mgr.waitForCompletion(id, 5000);
    expect(result.status).toBe('completed');
  });

  it('waitForCompletion resolves immediately for terminal jobs', async () => {
    const id = mgr.createJob('done-op');
    mgr.complete(id);
    const result = await mgr.waitForCompletion(id, 1000);
    expect(result.status).toBe('completed');
  });

  it('emits events to listeners', () => {
    const events: string[] = [];
    mgr.addListener((job) => events.push(job.status));
    const id = mgr.createJob('listen-op');
    mgr.updateProgress(id, 50);
    mgr.complete(id);
    expect(events).toEqual(['queued', 'running', 'completed']);
  });

  it('cleanup removes old jobs', () => {
    const id = mgr.createJob('old-op');
    mgr.complete(id);
    // Manually backdate
    const job = mgr.getJob(id)!;
    job.completedAt = new Date(Date.now() - 7200000).toISOString();
    mgr.cleanup(3600000);
    expect(mgr.getJob(id)).toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // dependsOn queue + cascade
  // ---------------------------------------------------------------------------

  describe('dependsOn queue', () => {
    it('rejects createJob with unknown dependsOn ids', () => {
      expect(() =>
        mgr.createJob({ operation: 'b', dependsOn: ['not-a-real-id'] }),
      ).toThrow(/unknown dependsOn/);
    });

    it('rejects createJob with empty-string dep id', () => {
      const a = mgr.createJob('a');
      expect(() =>
        mgr.createJob({ operation: 'b', dependsOn: [a, ''] }),
      ).toThrow(/empty jobId/);
    });

    it('enqueueWorkflow with no deps runs immediately', async () => {
      const id = mgr.createJob('a');
      let ran = false;
      mgr.enqueueWorkflow(id, async () => {
        ran = true;
        mgr.complete(id, { ok: true });
      });
      await flush();
      expect(ran).toBe(true);
      expect(mgr.getJob(id)!.status).toBe('completed');
    });

    it('enqueueWorkflow with unresolved deps stays queued', async () => {
      const a = mgr.createJob('a');
      const b = mgr.createJob({ operation: 'b', dependsOn: [a] });
      let ran = false;
      mgr.enqueueWorkflow(b, async () => {
        ran = true;
        mgr.complete(b);
      });
      await flush();
      expect(ran).toBe(false);
      expect(mgr.getJob(b)!.status).toBe('queued');
    });

    it('dependent workflow runs once dep completes; resolvedDeps surfaces dep changes', async () => {
      const a = mgr.createJob('scene_create');
      const b = mgr.createJob({ operation: 'add_instrument', dependsOn: [a] });

      let seenDeps: Record<string, Record<string, unknown>> | null = null;
      mgr.enqueueWorkflow(b, async (deps) => {
        seenDeps = deps;
        mgr.complete(b, { changes: { trackId: 't1' } });
      });
      mgr.enqueueWorkflow(a, async () => {
        mgr.complete(a, { changes: { sceneId: 's1' } });
      });
      await flush();
      await flush();
      expect(mgr.getJob(b)!.status).toBe('completed');
      expect(seenDeps).toEqual({ [a]: { sceneId: 's1' } });
      expect((mgr.getJob(b)!.metadata as { resolvedDependencies?: unknown })
        .resolvedDependencies).toEqual({ [a]: { sceneId: 's1' } });
    });

    it('cascade-fails dependent when dep fails', async () => {
      const a = mgr.createJob('a');
      const b = mgr.createJob({ operation: 'b', dependsOn: [a] });
      let ran = false;
      mgr.enqueueWorkflow(b, async () => {
        ran = true;
      });
      mgr.fail(a, 'a went wrong');
      await flush();
      expect(ran).toBe(false);
      const bJob = mgr.getJob(b)!;
      expect(bJob.status).toBe('failed');
      expect(bJob.error).toMatch(/Cascade fail/);
      expect(bJob.error).toMatch(/a went wrong/);
    });

    it('cascade-fails dependent when dep is cancelled', async () => {
      const a = mgr.createJob('a');
      const b = mgr.createJob({ operation: 'b', dependsOn: [a] });
      mgr.enqueueWorkflow(b, async () => {
        mgr.complete(b);
      });
      mgr.cancel(a);
      await flush();
      expect(mgr.getJob(b)!.status).toBe('failed');
      expect(mgr.getJob(b)!.error).toMatch(/cancelled/);
    });

    it('does not run dependent if registered AFTER dep already failed', async () => {
      const a = mgr.createJob('a');
      mgr.fail(a, 'pre-failed');
      const b = mgr.createJob({ operation: 'b', dependsOn: [a] });
      let ran = false;
      mgr.enqueueWorkflow(b, async () => {
        ran = true;
      });
      await flush();
      expect(ran).toBe(false);
      expect(mgr.getJob(b)!.status).toBe('failed');
    });

    it('runs dependent immediately if registered AFTER dep already completed', async () => {
      const a = mgr.createJob('a');
      mgr.complete(a, { changes: { v: 1 } });
      const b = mgr.createJob({ operation: 'b', dependsOn: [a] });
      let seen: unknown = null;
      mgr.enqueueWorkflow(b, async (deps) => {
        seen = deps[a];
        mgr.complete(b);
      });
      await flush();
      expect(seen).toEqual({ v: 1 });
      expect(mgr.getJob(b)!.status).toBe('completed');
    });

    it('multiple dependents released when shared dep completes', async () => {
      const a = mgr.createJob('a');
      const b = mgr.createJob({ operation: 'b', dependsOn: [a] });
      const c = mgr.createJob({ operation: 'c', dependsOn: [a] });
      mgr.enqueueWorkflow(b, async () => mgr.complete(b));
      mgr.enqueueWorkflow(c, async () => mgr.complete(c));
      mgr.enqueueWorkflow(a, async () => mgr.complete(a, { changes: {} }));
      await flush();
      await flush();
      expect(mgr.getJob(b)!.status).toBe('completed');
      expect(mgr.getJob(c)!.status).toBe('completed');
    });

    it('multi-dep gate: dependent waits for ALL deps', async () => {
      const a = mgr.createJob('a');
      const b = mgr.createJob('b');
      const c = mgr.createJob({ operation: 'c', dependsOn: [a, b] });
      let ran = false;
      mgr.enqueueWorkflow(c, async () => {
        ran = true;
        mgr.complete(c);
      });
      mgr.complete(a, { changes: {} });
      await flush();
      expect(ran).toBe(false);
      expect(mgr.getJob(c)!.status).toBe('queued');
      mgr.complete(b, { changes: {} });
      await flush();
      expect(ran).toBe(true);
      expect(mgr.getJob(c)!.status).toBe('completed');
    });

    it('thrown workflow error fails the job', async () => {
      const id = mgr.createJob('a');
      mgr.enqueueWorkflow(id, async () => {
        throw new Error('boom');
      });
      await flush();
      expect(mgr.getJob(id)!.status).toBe('failed');
      expect(mgr.getJob(id)!.error).toBe('boom');
    });
  });
});
