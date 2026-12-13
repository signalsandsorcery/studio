/**
 * S-602 (S-599 D33 A2/A5): the refresh trigger on core projects.
 *   - a change that folds an undo or a redo (`stackMove`) refreshes at once, not after the debounce;
 *   - refreshes are serialised: a trigger while one runs re-runs exactly once after it;
 *   - a change made only by the core's derived class (`core:derived`, the refresh's own writes, including a lane's
 *     key patch on `track:<id>:meta`) never triggers one;
 *   - a core project's open (`project:switched`) re-derives once; the legacy path ignores it.
 * And the store side: an `intentApplied` with `undoes` / `redoes` makes the change it folds into a stack move.
 */
import { describe, it, expect, afterEach, jest } from '@jest/globals';

import { CORE_DERIVED_ACTOR, initSidechainRefresh, isOnlyDerivedChange } from '../sidechain-refresh-service';
import { DomainEventBus } from '../domain-event-bus';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { CoreDocumentStore, type CoreDocumentChange } from '../core-document-store';
import { snapshot } from './fixtures/core-s3-transcripts';

const ANIMATE = '@signalsandsorcery/animate';
const ROWS = [{ pluginId: ANIMATE, sceneId: 'scene-1', animate: true }];

type Invoke = (pluginId: string, method: string, args: unknown[], activeSceneId: string | null | undefined) => Promise<unknown>;

function changed(patch: Partial<{ scope: string[]; actor: string | null; actors: string[]; stackMove: true; reason: 'intent' | 'resync' }>): void {
  DomainEventBus.getInstance().emit(
    makeDomainEvent('core:document-changed', {
      projectId: 'core:/p.sasproject',
      seq: 9,
      fromSeq: 8,
      scope: patch.scope ?? [],
      actor: patch.actor ?? 'user',
      actors: patch.actors ?? [patch.actor ?? 'user'],
      reason: patch.reason ?? 'intent',
      ...(patch.stackMove ? { stackMove: patch.stackMove } : {}),
    })
  );
}

async function drain(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

let stop: (() => void) | null = null;

afterEach(() => {
  stop?.();
  stop = null;
  jest.useRealTimers();
});

function start(invoke: jest.Mock<Invoke>, isCore = true): void {
  stop = initSidechainRefresh({ invoke, listConfiguredBuses: () => ROWS, debounceMs: 100, isCoreProject: () => isCore, isAnimateInputChange: (s) => s.some((k) => k === '*' || k.endsWith(':notes') || k.endsWith(':meta')) });
}

describe('the trigger on core projects', () => {
  it('an undo or a redo refreshes at once (no debounce)', async () => {
    jest.useFakeTimers();
    const invoke = jest.fn<Invoke>().mockResolvedValue(undefined);
    start(invoke);
    changed({ scope: ['clip:c1:notes'], stackMove: true });
    await drain();
    expect(invoke).toHaveBeenCalledWith(ANIMATE, 'refreshAnimations', ['scene-1'], undefined);
    expect(invoke).toHaveBeenCalledTimes(1);
    // even a stack move whose scope names no input (an undo of a rename) re-derives: the stack moved
    changed({ scope: ['track:t1:name'], stackMove: true });
    await drain();
    expect(invoke).toHaveBeenCalledTimes(2);
    jest.advanceTimersByTime(500);
    await drain();
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('an ordinary input change still waits for the debounce', async () => {
    jest.useFakeTimers();
    const invoke = jest.fn<Invoke>().mockResolvedValue(undefined);
    start(invoke);
    changed({ scope: ['clip:c1:notes'] });
    await drain();
    expect(invoke).not.toHaveBeenCalled();
    jest.advanceTimersByTime(150);
    await drain();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('a change made only by derived writes never triggers (a lane key patch names track:<id>:meta)', async () => {
    jest.useFakeTimers();
    const invoke = jest.fn<Invoke>().mockResolvedValue(undefined);
    start(invoke);
    changed({ scope: ['track:t1:volumeAutomation', 'track:t1:meta'], actor: CORE_DERIVED_ACTOR, actors: [CORE_DERIVED_ACTOR] });
    jest.advanceTimersByTime(500);
    await drain();
    expect(invoke).not.toHaveBeenCalled();
    // folded with the user's own write it does
    changed({ scope: ['track:t1:meta'], actor: CORE_DERIVED_ACTOR, actors: ['user', CORE_DERIVED_ACTOR] });
    jest.advanceTimersByTime(150);
    await drain();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('serialised: a trigger during a running refresh re-runs exactly once after it', async () => {
    const gates: Array<() => void> = [];
    const invoke = jest.fn<Invoke>().mockImplementation(
      () =>
        new Promise<unknown>((resolve) => {
          gates.push(() => resolve(undefined));
        })
    );
    start(invoke);
    changed({ stackMove: true });
    await drain();
    expect(invoke).toHaveBeenCalledTimes(1);
    changed({ stackMove: true });
    changed({ stackMove: true });
    await drain();
    expect(invoke).toHaveBeenCalledTimes(1); // the first still runs
    gates.shift()?.();
    await drain();
    expect(invoke).toHaveBeenCalledTimes(2); // one re-run for both triggers
    gates.shift()?.();
    await drain();
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('a core project\'s open re-derives once (A5); the legacy path ignores project:switched', async () => {
    jest.useFakeTimers();
    const invoke = jest.fn<Invoke>().mockResolvedValue(undefined);
    start(invoke);
    DomainEventBus.getInstance().emit(makeDomainEvent('project:switched', { projectId: 'core:/p.sasproject' }));
    jest.advanceTimersByTime(150);
    await drain();
    expect(invoke).toHaveBeenCalledTimes(1);
    stop?.();
    const legacy = jest.fn<Invoke>().mockResolvedValue(undefined);
    start(legacy, false);
    DomainEventBus.getInstance().emit(makeDomainEvent('project:switched', { projectId: 'p1' }));
    jest.advanceTimersByTime(150);
    await drain();
    expect(legacy).not.toHaveBeenCalled();
  });

  it('isOnlyDerivedChange', () => {
    expect(isOnlyDerivedChange({ actor: CORE_DERIVED_ACTOR, actors: [CORE_DERIVED_ACTOR] })).toBe(true);
    expect(isOnlyDerivedChange({ actor: CORE_DERIVED_ACTOR, actors: [] })).toBe(true);
    expect(isOnlyDerivedChange({ actor: CORE_DERIVED_ACTOR, actors: ['user', CORE_DERIVED_ACTOR] })).toBe(false);
    expect(isOnlyDerivedChange({ actor: null, actors: [] })).toBe(false);
  });
});

describe('the store marks a stack move', () => {
  it('an intentApplied with undoes / redoes folds into a change with stackMove; an ordinary one has none', async () => {
    const emitted: CoreDocumentChange[] = [];
    let seq = 3;
    const store = new CoreDocumentStore({
      fetchSnapshot: async () => ({ ok: true, data: { ...snapshot({ seq }), undo: { depth: 1, redoDepth: 0, stackSeq: seq } } }),
      fetchClips: async () => ({ ok: true, data: { clips: [] } }),
      emit: (c) => emitted.push(c),
      now: () => 0,
      warn: () => undefined,
    });
    expect(store.reset({ ...snapshot({ seq }), undo: { depth: 1, redoDepth: 0, stackSeq: 3 } }, 'core:/p.sasproject').ok).toBe(true);
    expect(store.getDocument()?.undo.stackSeq).toBe(3);
    seq = 4;
    store.handleEvent('intentApplied', { seq: 4, actor: 'user', command: 'clip.editNotes', scope: ['clip:c1:notes'], stackSeq: 4 });
    await store.whenIdle();
    seq = 5;
    store.handleEvent('intentApplied', { seq: 5, actor: 'user', command: 'intent.undo', scope: ['clip:c1:notes'], undoes: 4, stackSeq: 5 });
    await store.whenIdle();
    seq = 6;
    store.handleEvent('intentApplied', { seq: 6, actor: CORE_DERIVED_ACTOR, command: 'intent.batch', scope: ['track:t1:meta'], stackSeq: 5 });
    await store.whenIdle();
    expect(emitted.map((c) => [c.seq, c.stackMove === true])).toEqual([
      [4, false],
      [5, true],
      [6, false],
    ]);
    expect(store.getDocument()?.undo.stackSeq).toBe(6);
  });
});
