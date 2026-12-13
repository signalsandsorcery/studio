/**
 * tryInitializeWithPersistedData single-flight (Phase 4 load-dedup).
 *
 * The 2s init poll's setInterval callback is async, and on a large project a
 * cycle (engine sync + 4-query DB load) outlives the 2s interval — so without a
 * guard each tick stacked another concurrent full sync+load (~5× observed). The
 * method now no-ops while a previous cycle is in flight.
 *
 * The concrete service auto-starts polling in its constructor, so we build a
 * bare instance via Object.create (no constructor side effects) and drive the
 * private method directly — `projectBinding.getCurrentProject` (its first awaited step since S-591C dropped the
 * retired loop-state read) is stubbed to a controllable pending promise so we can hold one cycle "in flight".
 */

import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { LoopProjectServiceCore } from '../loop-project-service';

type Testable = {
  initializationInFlight: boolean;
  currentProject: unknown;
  tryInitializeWithPersistedData: () => Promise<boolean>;
};

/** The renderer's projectBinding.getCurrentProject stub (the cycle's first awaited IPC). */
function stubGetCurrentProject(fn: () => Promise<unknown>): void {
  (window as unknown as { electronAPI?: unknown }).electronAPI = { projectBinding: { getCurrentProject: fn } };
}

function bareService(): Testable {
  // Bypass the constructor (which would start the real 2s poll + transport poll).
  const svc = Object.create(LoopProjectServiceCore.prototype) as Testable;
  svc.initializationInFlight = false;
  svc.currentProject = null; // method returns false cleanly with no project
  return svc;
}

describe('LoopProjectService init poll — single-flight guard', () => {
  // The method early-returns under jsdom if `window.electronAPI` is missing
  // (the "API not ready yet" guard fires before the single-flight section). Each
  // test installs a projectBinding stub so the in-flight path runs past that guard.
  beforeEach(() => {
    (window as unknown as { electronAPI?: unknown }).electronAPI = {};
  });
  afterEach(() => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('no-ops a second cycle while the first is still in flight', async () => {
    const svc = bareService();
    let resolveLoad!: (v: unknown) => void;
    const loadSpy = jest
      .fn<() => Promise<unknown>>()
      .mockImplementation(() => new Promise((resolve) => { resolveLoad = resolve; }));
    stubGetCurrentProject(loadSpy);

    // First cycle: enters, latches, and parks at `await getCurrentProject()`.
    const cycle1 = svc.tryInitializeWithPersistedData();
    // Second cycle (a poll tick firing before cycle1 finished): guarded out.
    await expect(svc.tryInitializeWithPersistedData()).resolves.toBe(false);

    // The expensive load only ran for the first cycle.
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(svc.initializationInFlight).toBe(true);

    // Let cycle1 finish and confirm the latch releases.
    resolveLoad(null);
    await cycle1;
    expect(svc.initializationInFlight).toBe(false);
  });

  it('allows the next cycle once the previous one settles', async () => {
    const svc = bareService();
    const loadSpy = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue(null);
    stubGetCurrentProject(loadSpy);

    await svc.tryInitializeWithPersistedData();
    expect(svc.initializationInFlight).toBe(false);

    await svc.tryInitializeWithPersistedData();
    // Both cycles ran their load — the guard only blocks *concurrent* runs.
    expect(loadSpy).toHaveBeenCalledTimes(2);
  });

  it('releases the latch even if a cycle throws', async () => {
    const svc = bareService();
    stubGetCurrentProject(
      jest
        .fn<() => Promise<unknown>>()
        .mockRejectedValueOnce(new Error('load boom'))
        .mockResolvedValue(null),
    );

    // The method catches internally and returns false; the latch must still clear.
    await expect(svc.tryInitializeWithPersistedData()).resolves.toBe(false);
    expect(svc.initializationInFlight).toBe(false);

    // Next cycle is not wedged shut.
    await expect(svc.tryInitializeWithPersistedData()).resolves.toBe(false);
  });
});
