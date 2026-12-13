/**
 * project-transition-guard — one project open / create / bind at a time.
 *
 * Pins the contract every entry point relies on:
 *   - idle → the work runs and its result passes through untouched;
 *   - busy → the second caller gets a structured `busy` envelope and its
 *     work is NEVER started (no queueing);
 *   - the slot is released when the work settles — resolve OR throw — so a
 *     failed open can't wedge the app in a permanent "busy" state.
 */

import {
  runExclusiveProjectTransition,
  isProjectTransitionInProgress,
  getProjectTransitionInProgress,
  isProjectTransitionBusyResult,
  buildProjectTransitionBusyResult,
  __resetProjectTransitionGuardForTesting,
  type ProjectTransitionKind,
} from '../project-transition-guard';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('runExclusiveProjectTransition', () => {
  beforeEach(() => {
    __resetProjectTransitionGuardForTesting();
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('runs the work when idle and passes its result through', async () => {
    const work = jest.fn(async () => ({ success: true, projectId: 'p1' }));

    const result = await runExclusiveProjectTransition('open', 'p1', work);

    expect(work).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ success: true, projectId: 'p1' });
    expect(isProjectTransitionInProgress()).toBe(false);
    expect(getProjectTransitionInProgress()).toBeNull();
  });

  it('reports the in-flight transition while the work is running', async () => {
    const gate = deferred<{ success: boolean }>();
    const pending = runExclusiveProjectTransition('new', 'Untitled', () => gate.promise);

    expect(isProjectTransitionInProgress()).toBe(true);
    const info = getProjectTransitionInProgress();
    expect(info?.kind).toBe('new');
    expect(info?.label).toBe('Untitled');
    expect(typeof info?.startedAt).toBe('number');

    gate.resolve({ success: true });
    await pending;
    expect(isProjectTransitionInProgress()).toBe(false);
  });

  it('refuses a second transition while the first is in flight — and never starts it', async () => {
    const gate = deferred<{ success: boolean }>();
    const first = runExclusiveProjectTransition('open', 'proj-1', () => gate.promise);
    const secondWork = jest.fn(async () => ({ success: true }));

    const refusal = await runExclusiveProjectTransition('open', 'proj-2', secondWork);

    expect(secondWork).not.toHaveBeenCalled();
    expect(isProjectTransitionBusyResult(refusal)).toBe(true);
    if (!isProjectTransitionBusyResult(refusal)) throw new Error('expected busy envelope');
    expect(refusal.success).toBe(false);
    expect(refusal.busy).toBe(true);
    expect(refusal.code).toBe('PROJECT_TRANSITION_IN_PROGRESS');
    expect(refusal.error).toMatch(/still opening/);
    expect(refusal.inProgress.kind).toBe('open');
    expect(refusal.inProgress.label).toBe('proj-1');

    // The first transition is unaffected by the refused second one.
    gate.resolve({ success: true });
    await expect(first).resolves.toEqual({ success: true });
    expect(isProjectTransitionInProgress()).toBe(false);
  });

  it('refuses every kind while any kind is in flight', async () => {
    const gate = deferred<{ success: boolean }>();
    const first = runExclusiveProjectTransition('bind', '/tmp/x.sasproj', () => gate.promise);

    const kinds: ProjectTransitionKind[] = ['open', 'open-file', 'new', 'bind'];
    for (const kind of kinds) {
      const work = jest.fn(async () => ({ success: true }));
      const refusal = await runExclusiveProjectTransition(kind, `attempt-${kind}`, work);
      expect(work).not.toHaveBeenCalled();
      expect(isProjectTransitionBusyResult(refusal)).toBe(true);
    }

    gate.resolve({ success: true });
    await first;
  });

  it('releases the slot when the work resolves, so the next transition proceeds', async () => {
    await runExclusiveProjectTransition('open', 'proj-1', async () => ({ success: false, error: 'not found' }));

    const nextWork = jest.fn(async () => ({ success: true }));
    const next = await runExclusiveProjectTransition('open', 'proj-2', nextWork);

    expect(nextWork).toHaveBeenCalledTimes(1);
    expect(next).toEqual({ success: true });
  });

  it('releases the slot when the work throws (and rethrows), so a failed open never wedges the guard', async () => {
    const boom = new Error('engine exploded');
    await expect(
      runExclusiveProjectTransition('open', 'proj-1', async () => {
        throw boom;
      })
    ).rejects.toBe(boom);

    expect(isProjectTransitionInProgress()).toBe(false);

    const nextWork = jest.fn(async () => ({ success: true }));
    const next = await runExclusiveProjectTransition('new', 'Untitled', nextWork);
    expect(nextWork).toHaveBeenCalledTimes(1);
    expect(next).toEqual({ success: true });
  });

  it('describes each kind in the busy message so the UI can show it verbatim', () => {
    const at = 1_000;
    const msg = (kind: ProjectTransitionKind): string =>
      buildProjectTransitionBusyResult({ kind, label: 'x', startedAt: at }).error;

    expect(msg('open')).toMatch(/^A project is still opening — /);
    expect(msg('open-file')).toMatch(/^A project is still opening from disk — /);
    expect(msg('new')).toMatch(/^A project is still being created — /);
    expect(msg('bind')).toMatch(/^A project is still being bound — /);
  });

  it('isProjectTransitionBusyResult rejects ordinary failures and non-objects', () => {
    expect(isProjectTransitionBusyResult({ success: false, error: 'Project not found' })).toBe(false);
    expect(isProjectTransitionBusyResult({ success: false, busy: true })).toBe(false); // no code
    expect(isProjectTransitionBusyResult(null)).toBe(false);
    expect(isProjectTransitionBusyResult('busy')).toBe(false);
    expect(
      isProjectTransitionBusyResult(
        buildProjectTransitionBusyResult({ kind: 'open', label: 'p', startedAt: 0 })
      )
    ).toBe(true);
  });
});
