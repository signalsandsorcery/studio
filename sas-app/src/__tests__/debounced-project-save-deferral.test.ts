/**
 * Deck-operation deferral + project:save metrics for the debounced project
 * save (2026-07-26 perf audit).
 *
 * Why this exists: play-start mutations schedule a save, so the 500ms
 * debounce used to land engine `project.save` ~500ms after EVERY play —
 * exactly when the sandboxed synths are busiest. The engine runs save
 * synchronously on its message thread, so that collision stalled the whole
 * RPC surface (observed 5.0s) and inflated the play operation itself.
 * The fix defers the debounced save while a deck operation is in a
 * transitional state, bounded by a hard cap so durability can't be starved.
 */

jest.mock('../main/services/deck-operation-manager', () => ({
  getDeckOperationManager: () => ({ isAnyDeckBusy: () => mockDeckBusy }),
}));

jest.mock('../main/services/metrics-logger', () => ({
  logMetricsEvent: jest.fn(),
}));

jest.mock('../main/services/engine-save-guard', () => ({
  isEngineSaveSuppressed: () => mockSuppressed,
}));

let mockDeckBusy = false;
let mockSuppressed = false;

import {
  scheduleProjectSave,
  flushPendingProjectSave,
  __resetDebouncedProjectSaveForTesting,
} from '../main/services/debounced-project-save';
import { logMetricsEvent } from '../main/services/metrics-logger';
import type { EngineClient } from '../audio-engine/engine-client';

const DEBOUNCE_MS = 500;
const RECHECK_MS = 250;
const MAX_DEFER_MS = 4000;

function makeEngine() {
  const projectSave = jest.fn(async () => ({
    ok: true,
    data: { success: true, flushMs: 12, xmlMs: 3, writeMs: 4, pluginsFlushed: 7 },
  }));
  return {
    engine: { projectSave } as unknown as EngineClient,
    projectSave,
  };
}

function metricsMock(): jest.Mock {
  return logMetricsEvent as unknown as jest.Mock;
}

describe('debounced project save — deck-op deferral + metrics', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockDeckBusy = false;
    mockSuppressed = false;
    metricsMock().mockClear();
  });

  afterEach(() => {
    __resetDebouncedProjectSaveForTesting();
    jest.useRealTimers();
  });

  test('runs the save after the debounce window when no deck op is in flight', async () => {
    const { engine, projectSave } = makeEngine();
    scheduleProjectSave(engine);

    await jest.advanceTimersByTimeAsync(DEBOUNCE_MS - 1);
    expect(projectSave).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);
    expect(projectSave).toHaveBeenCalledTimes(1);

    expect(metricsMock()).toHaveBeenCalledTimes(1);
    const [event, extra] = metricsMock().mock.calls[0];
    expect(event).toBe('project:save');
    expect(extra).toMatchObject({
      ok: true,
      deferredMs: 0,
      flushMs: 12,
      xmlMs: 3,
      writeMs: 4,
      pluginsFlushed: 7,
    });
  });

  test('coalesces rapid schedules into a single save', async () => {
    const { engine, projectSave } = makeEngine();
    scheduleProjectSave(engine);
    await jest.advanceTimersByTimeAsync(100);
    scheduleProjectSave(engine);
    await jest.advanceTimersByTimeAsync(100);
    scheduleProjectSave(engine);

    await jest.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(projectSave).toHaveBeenCalledTimes(1);
  });

  test('defers while a deck operation is in flight, saves right after it clears', async () => {
    const { engine, projectSave } = makeEngine();
    mockDeckBusy = true;
    scheduleProjectSave(engine);

    // Debounce fires into a busy deck op -> deferred in RECHECK_MS steps.
    await jest.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(projectSave).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(RECHECK_MS);
    expect(projectSave).not.toHaveBeenCalled();

    mockDeckBusy = false;
    await jest.advanceTimersByTimeAsync(RECHECK_MS);
    expect(projectSave).toHaveBeenCalledTimes(1);

    const [, extra] = metricsMock().mock.calls[0];
    expect((extra as { deferredMs: number }).deferredMs).toBeGreaterThanOrEqual(RECHECK_MS);
  });

  test('defer cap: a permanently busy deck cannot starve durability', async () => {
    const { engine, projectSave } = makeEngine();
    mockDeckBusy = true;
    scheduleProjectSave(engine);

    // Debounce + full defer window + one recheck step: must have saved by now
    // even though the deck never went idle.
    await jest.advanceTimersByTimeAsync(DEBOUNCE_MS + MAX_DEFER_MS + RECHECK_MS);
    expect(projectSave).toHaveBeenCalledTimes(1);

    const [, extra] = metricsMock().mock.calls[0];
    expect((extra as { deferredMs: number }).deferredMs).toBeGreaterThanOrEqual(MAX_DEFER_MS);
  });

  test('flushPendingProjectSave bypasses the deferral (quit/close path)', async () => {
    const { engine, projectSave } = makeEngine();
    mockDeckBusy = true;
    scheduleProjectSave(engine);

    await flushPendingProjectSave();
    expect(projectSave).toHaveBeenCalledTimes(1);
  });

  test('suppressed saves (degraded load) are still dropped', async () => {
    const { engine, projectSave } = makeEngine();
    mockSuppressed = true;
    scheduleProjectSave(engine);

    await jest.advanceTimersByTimeAsync(DEBOUNCE_MS + MAX_DEFER_MS);
    expect(projectSave).not.toHaveBeenCalled();
    expect(metricsMock()).not.toHaveBeenCalled();
  });
});
