/**
 * Auto-save rate limiting + batch suppression (2026-07-26 follow-ups).
 *
 * The post-fix monitored session showed two save-frequency pathologies the
 * debounce alone cannot prevent: (1) a continuous mutation stream chains full
 * saves back-to-back (~20/min, each occupying the engine message thread), and
 * (2) a scene-freeze batch schedules one save per frozen track. These tests
 * pin the fixes: a minimum spacing between auto-save completions, and
 * begin/endProjectSaveBatch collapsing per-item saves into one.
 */

jest.mock('../main/services/deck-operation-manager', () => ({
  getDeckOperationManager: () => ({ isAnyDeckBusy: () => false }),
}));

jest.mock('../main/services/metrics-logger', () => ({
  logMetricsEvent: jest.fn(),
}));

jest.mock('../main/services/engine-save-guard', () => ({
  isEngineSaveSuppressed: () => false,
}));

import {
  scheduleProjectSave,
  flushPendingProjectSave,
  beginProjectSaveBatch,
  endProjectSaveBatch,
  __resetDebouncedProjectSaveForTesting,
} from '../main/services/debounced-project-save';
import type { EngineClient } from '../audio-engine/engine-client';

const DEBOUNCE_MS = 500;
const MIN_SPACING_MS = 5000;

function makeEngine() {
  const projectSave = jest.fn(async () => ({
    ok: true,
    data: { success: true, flushMs: 1, xmlMs: 1, writeMs: 1, pluginsFlushed: 1 },
  }));
  return {
    engine: { projectSave } as unknown as EngineClient,
    projectSave,
  };
}

describe('debounced project save — spacing + batch suppression', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    __resetDebouncedProjectSaveForTesting();
    jest.useRealTimers();
  });

  test('auto-saves keep a minimum spacing between completions', async () => {
    const { engine, projectSave } = makeEngine();

    scheduleProjectSave(engine);
    await jest.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(projectSave).toHaveBeenCalledTimes(1);

    // Immediately mutate again: the debounce fires inside the spacing window
    // and must re-arm instead of saving.
    scheduleProjectSave(engine);
    await jest.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(projectSave).toHaveBeenCalledTimes(1);

    // Once the spacing window elapses, the pending save runs.
    await jest.advanceTimersByTimeAsync(MIN_SPACING_MS);
    expect(projectSave).toHaveBeenCalledTimes(2);
  });

  test('a schedule arriving mid-save re-enters through the gates, not inline', async () => {
    const { projectSave } = makeEngine();
    let releaseSave: () => void = () => undefined;
    projectSave.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseSave = () =>
            resolve({
              ok: true,
              data: { success: true, flushMs: 1, xmlMs: 1, writeMs: 1, pluginsFlushed: 1 },
            });
        }) as never
    );
    const engine = { projectSave } as unknown as EngineClient;

    scheduleProjectSave(engine);
    await jest.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(projectSave).toHaveBeenCalledTimes(1); // in flight, unresolved

    scheduleProjectSave(engine); // mutation during the running save
    releaseSave();
    await Promise.resolve(); // let the finally block run
    await Promise.resolve();

    // Pre-fix behavior re-ran immediately; now nothing runs until the gates pass.
    expect(projectSave).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(DEBOUNCE_MS + MIN_SPACING_MS);
    expect(projectSave).toHaveBeenCalledTimes(2);
  });

  test('a save batch collapses per-item schedules into one save at batch end', async () => {
    const { engine, projectSave } = makeEngine();

    beginProjectSaveBatch();
    for (let i = 0; i < 8; i++) {
      scheduleProjectSave(engine);
      await jest.advanceTimersByTimeAsync(1000);
    }
    expect(projectSave).not.toHaveBeenCalled();

    endProjectSaveBatch();
    await jest.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(projectSave).toHaveBeenCalledTimes(1);
  });

  test('nested batches only release at the outermost end', async () => {
    const { engine, projectSave } = makeEngine();

    beginProjectSaveBatch();
    beginProjectSaveBatch();
    scheduleProjectSave(engine);
    endProjectSaveBatch();
    await jest.advanceTimersByTimeAsync(DEBOUNCE_MS + 1000);
    expect(projectSave).not.toHaveBeenCalled();

    endProjectSaveBatch();
    await jest.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(projectSave).toHaveBeenCalledTimes(1);
  });

  test('flushPendingProjectSave bypasses batch suppression and spacing', async () => {
    const { engine, projectSave } = makeEngine();

    beginProjectSaveBatch();
    scheduleProjectSave(engine);
    await flushPendingProjectSave();
    expect(projectSave).toHaveBeenCalledTimes(1);
    endProjectSaveBatch();

    // Immediately after a save (inside the spacing window), an explicit flush
    // of a newly scheduled save must still save NOW.
    scheduleProjectSave(engine);
    await flushPendingProjectSave();
    expect(projectSave).toHaveBeenCalledTimes(2);
  });
});
