/**
 * Unit tests for the project-save progress tracker: broadcast edges (0→1 and
 * 1→0 only), idempotent end handles, idle waiting, and broadcaster-failure
 * isolation.
 */

import {
  configureProjectSaveProgressBroadcaster,
  beginProjectDocumentSave,
  isProjectDocumentSaveInFlight,
  whenProjectDocumentSavesIdle,
  __resetProjectSaveProgressForTesting,
} from '../project-save-progress';

afterEach(() => {
  __resetProjectSaveProgressForTesting();
});

describe('begin/end broadcast edges', () => {
  it('broadcasts active:true on the first begin and active:false on the last end', () => {
    const broadcast = jest.fn();
    configureProjectSaveProgressBroadcaster(broadcast);

    const end = beginProjectDocumentSave({ projectId: 'p1', filePath: '/x/p.sas' });
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenLastCalledWith({
      active: true,
      projectId: 'p1',
      filePath: '/x/p.sas',
    });
    expect(isProjectDocumentSaveInFlight()).toBe(true);

    end();
    expect(broadcast).toHaveBeenCalledTimes(2);
    expect(broadcast).toHaveBeenLastCalledWith({
      active: false,
      projectId: 'p1',
      filePath: '/x/p.sas',
    });
    expect(isProjectDocumentSaveInFlight()).toBe(false);
  });

  it('does not re-broadcast for overlapping saves (single active window)', () => {
    const broadcast = jest.fn();
    configureProjectSaveProgressBroadcaster(broadcast);

    const endA = beginProjectDocumentSave({ projectId: 'p1', filePath: '/a.sas' });
    const endB = beginProjectDocumentSave({ projectId: 'p1', filePath: '/b.sas' });
    expect(broadcast).toHaveBeenCalledTimes(1); // only the 0→1 edge

    endA();
    expect(broadcast).toHaveBeenCalledTimes(1); // still one in flight
    expect(isProjectDocumentSaveInFlight()).toBe(true);

    endB();
    expect(broadcast).toHaveBeenCalledTimes(2); // the 1→0 edge
    expect(isProjectDocumentSaveInFlight()).toBe(false);
  });

  it('end handles are idempotent — double-calling cannot underflow the count', () => {
    const broadcast = jest.fn();
    configureProjectSaveProgressBroadcaster(broadcast);

    const endA = beginProjectDocumentSave({ projectId: 'p1', filePath: '/a.sas' });
    endA();
    endA(); // no-op
    expect(isProjectDocumentSaveInFlight()).toBe(false);

    // A fresh begin still broadcasts its edges correctly after the double end.
    const endB = beginProjectDocumentSave({ projectId: 'p1', filePath: '/b.sas' });
    expect(broadcast).toHaveBeenLastCalledWith(expect.objectContaining({ active: true }));
    endB();
    expect(broadcast).toHaveBeenLastCalledWith(expect.objectContaining({ active: false }));
  });

  it('a throwing broadcaster never breaks the save path', () => {
    configureProjectSaveProgressBroadcaster(() => {
      throw new Error('renderer gone');
    });
    const end = beginProjectDocumentSave({ projectId: 'p1', filePath: '/a.sas' });
    expect(() => end()).not.toThrow();
    expect(isProjectDocumentSaveInFlight()).toBe(false);
  });
});

describe('whenProjectDocumentSavesIdle', () => {
  it('resolves immediately when nothing is in flight', async () => {
    await expect(whenProjectDocumentSavesIdle()).resolves.toBeUndefined();
  });

  it('waits until the in-flight save ends', async () => {
    const end = beginProjectDocumentSave({ projectId: 'p1', filePath: '/a.sas' });

    let idle = false;
    const waiter = whenProjectDocumentSavesIdle().then(() => {
      idle = true;
    });

    // Give the waiter every chance to (incorrectly) resolve early.
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(idle).toBe(false);

    end();
    await waiter;
    expect(idle).toBe(true);
  });

  it('resolves only after post-save bookkeeping microtasks have run', async () => {
    const end = beginProjectDocumentSave({ projectId: 'p1', filePath: '/a.sas' });

    // Simulates the save caller's continuation (markDocumentClean etc.):
    // queued as a microtask at end() time, it must run BEFORE the idle waiter.
    let bookkeepingRan = false;
    const order: string[] = [];
    const waiter = whenProjectDocumentSavesIdle().then(() => {
      order.push('idle');
      expect(bookkeepingRan).toBe(true);
    });

    end();
    void Promise.resolve().then(() => {
      bookkeepingRan = true;
      order.push('bookkeeping');
    });

    await waiter;
    expect(order).toEqual(['bookkeeping', 'idle']);
  });
});
