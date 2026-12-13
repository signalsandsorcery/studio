/**
 * S-255 (Steve, D-104) — the freeze-operation busy state: open from the first
 * item to the last, nested for Freeze ALL, released by its owner or by its
 * safety timeout, and one wording for every refused Play.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

import {
  FREEZE_OPERATION_IDLE_MS,
  FREEZE_OPERATION_MAX_MS,
  beginFreezeOperation,
  endFreezeOperation,
  freezePlayRefusal,
  getFreezeOperationSnapshot,
  isFreezeOperationInProgress,
  lazyFreezeOperation,
  resetFreezeOperationsForTests,
  setFreezeOperationBroadcaster,
} from '../freeze-operation-state';
import {
  describeFreezeOperation,
  freezePlayRefusalMessage,
  type FreezeOperationSnapshot,
} from '../../../shared/types/freeze-operation.types';

let pushes: FreezeOperationSnapshot[];

beforeEach(() => {
  resetFreezeOperationsForTests();
  pushes = [];
  setFreezeOperationBroadcaster((s: FreezeOperationSnapshot): void => {
    pushes.push(s);
  });
});

afterEach(() => {
  jest.useRealTimers();
  resetFreezeOperationsForTests();
});

describe('one operation', () => {
  it('is busy from begin to end, with item n of total, and every change is pushed', () => {
    expect(isFreezeOperationInProgress()).toBe(false);
    expect(freezePlayRefusal()).toBeNull();

    const op = beginFreezeOperation({ label: 'Verse', total: 3 });
    expect(isFreezeOperationInProgress()).toBe(true);
    op.startItem('Lead');
    op.startItem('Pad');
    expect(getFreezeOperationSnapshot()).toEqual({
      busy: true,
      progress: { label: 'Verse', current: 2, total: 3, item: 'Pad' },
      outer: null,
    });
    expect(freezePlayRefusal()).toEqual({
      code: 'FREEZE_IN_PROGRESS',
      message: 'Freezing 2/3… Play is blocked until the freeze completes or fails.',
    });

    op.end();
    op.end(); // idempotent
    expect(isFreezeOperationInProgress()).toBe(false);
    expect(freezePlayRefusal()).toBeNull();
    expect(pushes.map((s: FreezeOperationSnapshot) => s.progress?.current ?? null)).toEqual([0, 1, 2, null]);
    expect(pushes[pushes.length - 1]).toEqual({ busy: false, progress: null, outer: null });
  });

  it('two independent operations: busy until BOTH ended', () => {
    const a = beginFreezeOperation({ label: 'A', total: 1 });
    const b = beginFreezeOperation({ label: 'B', total: 1 });
    a.end();
    expect(isFreezeOperationInProgress()).toBe(true);
    expect(getFreezeOperationSnapshot().progress?.label).toBe('B');
    b.end();
    expect(isFreezeOperationInProgress()).toBe(false);
  });
});

describe('Freeze ALL: an outer operation across scenes, never released between them', () => {
  it('stays busy between two scene batches; the snapshot shows the scene count', () => {
    const outer = beginFreezeOperation({ label: 'Freeze all', total: 2, heldBy: 'renderer' });
    const s1 = beginFreezeOperation({ label: 'Verse', total: 3, parentId: outer.id });
    s1.startItem('Lead');
    expect(describeFreezeOperation(getFreezeOperationSnapshot())).toBe('Freezing 1/3 (scene 1/2)…');
    s1.end();
    // Between scenes: still busy (the outer operation holds it).
    expect(isFreezeOperationInProgress()).toBe(true);
    const s2 = beginFreezeOperation({ label: 'Chorus', total: 2, parentId: outer.id });
    s2.startItem('Bass');
    expect(describeFreezeOperation(getFreezeOperationSnapshot())).toBe('Freezing 1/2 (scene 2/2)…');
    s2.end();
    expect(endFreezeOperation(outer.id)).toBe(true);
    expect(isFreezeOperationInProgress()).toBe(false);
  });

  it('a renderer-held operation with no scene running releases itself after the idle timeout', () => {
    jest.useFakeTimers();
    const outer = beginFreezeOperation({ label: 'Freeze all', total: 2, heldBy: 'renderer' });
    const scene = beginFreezeOperation({ label: 'Verse', total: 1, parentId: outer.id });
    // A long scene batch never times the outer out while it runs.
    jest.advanceTimersByTime(FREEZE_OPERATION_IDLE_MS * 3);
    expect(isFreezeOperationInProgress()).toBe(true);
    scene.end();
    jest.advanceTimersByTime(FREEZE_OPERATION_IDLE_MS - 1);
    expect(isFreezeOperationInProgress()).toBe(true);
    jest.advanceTimersByTime(1);
    expect(isFreezeOperationInProgress()).toBe(false);
  });

  it('a main-owned operation its owner never ended is released by the safety cap', () => {
    jest.useFakeTimers();
    beginFreezeOperation({ label: 'Leaked', total: 1 });
    jest.advanceTimersByTime(FREEZE_OPERATION_MAX_MS - 1);
    expect(isFreezeOperationInProgress()).toBe(true);
    jest.advanceTimersByTime(1);
    expect(isFreezeOperationInProgress()).toBe(false);
  });
});

describe('lazyFreezeOperation', () => {
  it('opens nothing until begin (a cached / refused freeze never flashes the busy state)', () => {
    const lazy = lazyFreezeOperation();
    lazy.startItem('x');
    lazy.end();
    expect(pushes).toEqual([]);
    lazy.begin('Lead', 1);
    lazy.begin('Lead', 1); // once
    expect(getFreezeOperationSnapshot().progress).toEqual({ label: 'Lead', current: 0, total: 1, item: null });
    lazy.end();
    expect(isFreezeOperationInProgress()).toBe(false);
  });
});

describe('wording', () => {
  it('never shows 0/n, and says when Play works again', () => {
    expect(describeFreezeOperation({ busy: true, progress: { label: 'V', current: 0, total: 3, item: null }, outer: null })).toBe(
      'Freezing 1/3…'
    );
    expect(describeFreezeOperation({ busy: true, progress: null, outer: null })).toBe('Freezing…');
    expect(freezePlayRefusalMessage({ busy: true, progress: { label: 'V', current: 3, total: 3, item: 'x' }, outer: null })).toBe(
      'Freezing 3/3… Play is blocked until the freeze completes or fails.'
    );
  });
});
