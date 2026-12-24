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

import { createLoopProject } from '../../models/LoopProject';

type Testable = {
  startInitializationPolling: () => void;
  reloadTracks: () => Promise<void>;
  clearProject: () => void;
  initializationAttempts: number;
  hasInitialized: boolean;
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

  it.each(['clear', 'reject', 'reload', 'stable'])('S-1115: startup response ownership after %s', async (mode) => {
    const svc = bareService();
    const emit = jest.fn();
    const project = createLoopProject('A');
    Object.assign(svc, { currentProject: project, generationQueue: new Map(), emit });
    let resolve!: (value: unknown) => void;
    let reject!: (error: Error) => void;
    stubGetCurrentProject(() => new Promise<unknown>((ok, fail) => { resolve = ok; reject = fail; }));
    const first = svc.tryInitializeWithPersistedData();
    if (mode === 'reload') {
      stubGetCurrentProject(async () => ({ success: true, project: { id: project.id, tracks: [], tempo: 111 } }));
      await svc.reloadTracks();
    } else if (mode !== 'stable') {
      svc.clearProject();
    }
    const current = svc.currentProject as typeof project;
    current.tempo = current.currentLoop.bpm = 111;
    if (mode === 'reject') Object.assign(current.currentLoop, { tracks: [{ id: 'replacement' }] });
    emit.mockClear();
    const before = JSON.stringify(current);
    if (mode === 'reject') reject(new Error('late failed startup'));
    else resolve({ success: true, project: { tempo: 171, tracks: [] } });
    await first;
    if (mode === 'stable') {
      expect([current.tempo, current.currentLoop.bpm]).toEqual([171, 171]);
    } else {
      expect(JSON.stringify(current) === before).toBe(true);
      expect(emit).not.toHaveBeenCalled();
    }
  });

  it("the first load makes the stand-in the open song, by id and name too: the page takes the made-up tempo for the song's otherwise", async () => {
    const svc = bareService();
    const told: unknown[] = [];
    Object.assign(svc, { currentProject: createLoopProject('Stand-in'), generationQueue: new Map(), emit: (event: string, project: { id: string; name: string; tempo: number }) => {
      if (event === 'project-updated') told.push([project.id, project.name, project.tempo]);
    } });
    stubGetCurrentProject(async () => ({ success: true, project: { id: 'core:song', name: 'Song', tempo: 97, tracks: [] } }));
    await svc.tryInitializeWithPersistedData();
    expect(told).toEqual([['core:song', 'Song', 97]]);
  });

  it('S-1115: skipped ticks cannot trigger defaults while the initial read is pending', async () => {
    jest.useFakeTimers();
    try {
      const svc = bareService();
      const defaults = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
      Object.assign(svc, { initializationAttempts: 0, maxInitializationAttempts: 20, initializeWithDefaultData: defaults });
      stubGetCurrentProject(() => new Promise<unknown>(() => undefined));
      svc.startInitializationPolling();
      await jest.advanceTimersByTimeAsync(42000);
      expect(defaults).not.toHaveBeenCalled();
      expect(svc.initializationAttempts).toBe(0);
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  it('S-1115: a cleared project can start again without the old read releasing its latch', async () => {
    const svc = bareService();
    Object.assign(svc, { generationQueue: new Map(), emit: jest.fn() });
    const pending: Array<(value: unknown) => void> = [];
    stubGetCurrentProject(() => new Promise<unknown>(r => pending.push(r)));
    const first = svc.tryInitializeWithPersistedData();
    svc.clearProject();
    const second = svc.tryInitializeWithPersistedData();
    expect(pending).toHaveLength(2);
    pending[0]?.(null);
    await first;
    expect(svc.initializationInFlight).toBe(true);
    pending[1]?.(null);
    await second;
    expect(svc.initializationInFlight).toBe(false);
  });

  it('S-1115: a full reload supersedes initialization started during the read', async () => {
    const svc = bareService();
    const project = createLoopProject('A');
    const pending: Array<(value: unknown) => void> = [];
    Object.assign(svc, { currentProject: project, emit: jest.fn() });
    stubGetCurrentProject(() => new Promise<unknown>(r => pending.push(r)));
    const refresh = svc.reloadTracks();
    const late = svc.tryInitializeWithPersistedData();
    pending[0]?.({ success: true, project: { id: project.id, tracks: [], tempo: 111 } });
    await refresh;
    expect(project.tempo).toBe(111);
    pending[1]?.({ success: true, project: { tempo: 171, tracks: [] } });
    await late;
    expect(project.tempo).toBe(111);
    expect(project.currentLoop.bpm).toBe(111);
  });

  it('S-1115: completed misses still invoke defaults only once', async () => {
    jest.useFakeTimers();
    try {
      const svc = bareService();
      const defaults = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
      Object.assign(svc, { initializationAttempts: 0, maxInitializationAttempts: 2, initializeWithDefaultData: defaults });
      stubGetCurrentProject(async () => null);
      svc.startInitializationPolling();
      await jest.advanceTimersByTimeAsync(12000);
      expect(defaults).toHaveBeenCalledTimes(1);
      expect(svc.initializationAttempts).toBe(2);
      expect(svc.hasInitialized).toBe(true);
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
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
