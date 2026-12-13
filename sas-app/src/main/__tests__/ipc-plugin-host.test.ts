/**
 * Tests for IPC Plugin Host Dispatcher (ipc-plugin-host.ts)
 *
 * Validates:
 * - pluginHost:invoke routing for async, sync, void, and settings methods
 * - pluginHost:subscribe for all supported event types
 * - pluginHost:unsubscribe and cleanup logic
 * - Error propagation and edge cases
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

// ── Captured IPC handlers ──────────────────────────────────────────────

const ipcHandlers: Record<string, (...args: unknown[]) => Promise<unknown>> = {};

jest.mock('electron', () => ({
  ipcMain: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handle: jest.fn().mockImplementation((...ipcArgs: any[]) => {
      ipcHandlers[ipcArgs[0] as string] = ipcArgs[1] as (...args: unknown[]) => Promise<unknown>;
    }),
  },
}));

// ── Mock host ──────────────────────────────────────────────────────────

const mockHost: Record<string, unknown> = {
  _setActiveSceneId: jest.fn() as MockFn,
  settings: {
    get: jest.fn().mockReturnValue('default-val') as MockFn,
    set: jest.fn() as MockFn,
    getAll: jest.fn().mockReturnValue({ key1: 'val1' }) as MockFn,
  },
  getActiveSceneId: jest.fn().mockReturnValue('scene-1') as MockFn,
  getDataDirectory: jest.fn().mockReturnValue('/data/dir') as MockFn,
  showToast: jest.fn() as MockFn,
  setProgress: jest.fn() as MockFn,
  setStatusMessage: jest.fn() as MockFn,
  logMetric: jest.fn() as MockFn,
  createTrack: (jest.fn() as MockFn).mockResolvedValue({ id: 'track-1', name: 'Test' }),
  generateWithLLM: (jest.fn() as MockFn).mockResolvedValue({ content: 'llm-result' }),
  composeScene: (jest.fn() as MockFn).mockResolvedValue({ success: true, tracksCreated: 3 }),
  adoptSceneTracks: (jest.fn() as MockFn).mockResolvedValue([]),
  readMidiNotes: (jest.fn() as MockFn).mockResolvedValue({ clips: [] }),
  readTextFile: (jest.fn() as MockFn).mockResolvedValue('{"version":"3"}'),
  isAnySoloActive: (jest.fn() as MockFn).mockResolvedValue(false),
  getTrackFreezeState: (jest.fn() as MockFn).mockResolvedValue({ frozen: false, freezable: true }),
  onTrackStateChange: jest.fn().mockReturnValue(jest.fn()) as MockFn,
  onTransportEvent: jest.fn().mockReturnValue(jest.fn()) as MockFn,
  onSceneChange: jest.fn().mockReturnValue(jest.fn()) as MockFn,
  onDeckBoundary: jest.fn().mockReturnValue(jest.fn()) as MockFn,
  onComposeProgress: jest.fn().mockReturnValue(jest.fn()) as MockFn,
  onEngineReady: jest.fn().mockReturnValue(jest.fn()) as MockFn,
};

const mockRegistryGet = jest.fn().mockReturnValue({ host: mockHost }) as MockFn;

const mockNotifySceneChanged = (jest.fn() as MockFn).mockResolvedValue(undefined);

jest.mock('../services/plugin-registry', () => ({
  PluginRegistry: {
    getInstance: jest.fn().mockReturnValue({
      get: (...args: unknown[]) => mockRegistryGet(...args),
      notifySceneChanged: (...args: unknown[]) => mockNotifySceneChanged(...args),
    }),
  },
}));

jest.mock('../services/plugin-host-impl', () => ({
  PluginHostImpl: jest.fn(),
}));

import {
  registerPluginHostHandlers,
  cleanupPluginHostSubscriptions,
} from '../ipc-plugin-host';

// ── Helpers ────────────────────────────────────────────────────────────

const PLUGIN_ID = 'test-plugin';

function mockMainWindow(): { webContents: { send: MockFn } } {
  return { webContents: { send: jest.fn() as MockFn } };
}

function invokeHandler(
  ...args: unknown[]
): Promise<unknown> {
  return ipcHandlers['pluginHost:invoke']({}, ...args);
}

function subscribeHandler(
  pluginId: string,
  eventName: string
): Promise<unknown> {
  return ipcHandlers['pluginHost:subscribe']({}, pluginId, eventName);
}

function unsubscribeHandler(
  pluginId: string,
  eventName: string
): Promise<unknown> {
  return ipcHandlers['pluginHost:unsubscribe']({}, pluginId, eventName);
}

// ── Setup ──────────────────────────────────────────────────────────────

describe('IPC Plugin Host Dispatcher', () => {
  let mainWindow: ReturnType<typeof mockMainWindow>;

  beforeEach(() => {
    jest.clearAllMocks();
    // Reset module-level lastNotifiedSceneId between tests
    cleanupPluginHostSubscriptions();
    mainWindow = mockMainWindow();
    mockRegistryGet.mockReturnValue({ host: mockHost });
    mockNotifySceneChanged.mockReset().mockResolvedValue(undefined);

    // Reset all mockHost functions
    (mockHost._setActiveSceneId as MockFn).mockReset();
    (mockHost.getActiveSceneId as MockFn).mockReturnValue('scene-1');
    (mockHost.getDataDirectory as MockFn).mockReturnValue('/data/dir');
    (mockHost.showToast as MockFn).mockReset();
    (mockHost.setProgress as MockFn).mockReset();
    (mockHost.setStatusMessage as MockFn).mockReset();
    (mockHost.logMetric as MockFn).mockReset();
    (mockHost.createTrack as MockFn).mockResolvedValue({ id: 'track-1', name: 'Test' });
    (mockHost.generateWithLLM as MockFn).mockResolvedValue({ content: 'llm-result' });
    (mockHost.onTrackStateChange as MockFn).mockReturnValue(jest.fn());
    (mockHost.onTransportEvent as MockFn).mockReturnValue(jest.fn());
    (mockHost.onSceneChange as MockFn).mockReturnValue(jest.fn());
    (mockHost.onDeckBoundary as MockFn).mockReturnValue(jest.fn());
    (mockHost.onComposeProgress as MockFn).mockReturnValue(jest.fn());
    (mockHost.onEngineReady as MockFn).mockReturnValue(jest.fn());

    const settings = mockHost.settings as { get: MockFn; set: MockFn; getAll: MockFn };
    settings.get.mockReturnValue('default-val');
    settings.set.mockReset();
    settings.getAll.mockReturnValue({ key1: 'val1' });

    // Re-register handlers (clears activeSubscriptions state via module-level map)
    registerPluginHostHandlers(
      () => mainWindow as unknown as import('electron').BrowserWindow
    );
  });

  // ── O. pluginHost:invoke routing ───────────────────────────────────

  describe('pluginHost:invoke routing', () => {
    it('routes async method to correct host (createTrack)', async () => {
      const result = await invokeHandler(PLUGIN_ID, 'createTrack', [{ name: 'Test' }], 'scene-1');

      expect(mockHost.createTrack as MockFn).toHaveBeenCalledWith({ name: 'Test' });
      expect(result).toEqual({ id: 'track-1', name: 'Test' });
    });

    it('routes readMidiNotes via reflection (no per-method allowlist)', async () => {
      // readMidiNotes is not in any SYNC/VOID/settings special-case list — it
      // reaches the host purely through the reflection dispatch, the same path
      // the piano-roll Edit tab relies on. Proves the no-allowlist contract.
      (mockHost.readMidiNotes as MockFn).mockResolvedValueOnce({
        clips: [{ startTime: 0, endTime: 8, notes: [] }],
      });
      const result = await invokeHandler(PLUGIN_ID, 'readMidiNotes', ['t1'], 'scene-1');

      expect(mockHost.readMidiNotes as MockFn).toHaveBeenCalledWith('t1');
      expect(result).toEqual({ clips: [{ startTime: 0, endTime: 8, notes: [] }] });
    });

    it('routes settings.get to host.settings.get(key, default)', async () => {
      const result = await invokeHandler(PLUGIN_ID, 'settings.get', ['myKey', 'fallback'], 'scene-1');

      const settings = mockHost.settings as { get: MockFn };
      expect(settings.get).toHaveBeenCalledWith('myKey', 'fallback');
      expect(result).toBe('default-val');
    });

    it('routes settings.set to host.settings.set(key, value) and returns undefined', async () => {
      const result = await invokeHandler(PLUGIN_ID, 'settings.set', ['myKey', 42], 'scene-1');

      const settings = mockHost.settings as { set: MockFn };
      expect(settings.set).toHaveBeenCalledWith('myKey', 42);
      expect(result).toBeUndefined();
    });

    it('routes settings.getAll to host.settings.getAll()', async () => {
      const result = await invokeHandler(PLUGIN_ID, 'settings.getAll', [], 'scene-1');

      const settings = mockHost.settings as { getAll: MockFn };
      expect(settings.getAll).toHaveBeenCalled();
      expect(result).toEqual({ key1: 'val1' });
    });

    it('routes SYNC_METHODS (getActiveSceneId) and returns value directly', async () => {
      const result = await invokeHandler(PLUGIN_ID, 'getActiveSceneId', [], 'scene-1');

      expect(mockHost.getActiveSceneId as MockFn).toHaveBeenCalled();
      expect(result).toBe('scene-1');
    });

    it('routes VOID_EVENT_METHODS (showToast) and returns undefined', async () => {
      const result = await invokeHandler(PLUGIN_ID, 'showToast', ['Hello!', 'info'], 'scene-1');

      expect(mockHost.showToast as MockFn).toHaveBeenCalledWith('Hello!', 'info');
      expect(result).toBeUndefined();
    });

    it('throws for unknown method', async () => {
      await expect(
        invokeHandler(PLUGIN_ID, 'nonExistentMethod', [], 'scene-1')
      ).rejects.toThrow('Unknown PluginHost method: nonExistentMethod');
    });

    it('throws when plugin has no active host', async () => {
      mockRegistryGet.mockReturnValueOnce(null);

      await expect(
        invokeHandler('missing-plugin', 'createTrack', [{ name: 'X' }], 'scene-1')
      ).rejects.toThrow('No active PluginHost for plugin "missing-plugin"');
    });

    it('syncs activeSceneId on every call', async () => {
      await invokeHandler(PLUGIN_ID, 'createTrack', [{ name: 'T' }], 'scene-99');

      expect(mockHost._setActiveSceneId as MockFn).toHaveBeenCalledWith('scene-99');
    });

    it('calls notifySceneChanged on distinct scene ID change', async () => {
      await invokeHandler(PLUGIN_ID, 'createTrack', [{ name: 'T' }], 'scene-A');
      expect(mockNotifySceneChanged).toHaveBeenCalledWith('scene-A');

      // Same scene — should NOT fire again
      mockNotifySceneChanged.mockClear();
      await invokeHandler(PLUGIN_ID, 'createTrack', [{ name: 'T' }], 'scene-A');
      expect(mockNotifySceneChanged).not.toHaveBeenCalled();

      // Different scene — should fire
      await invokeHandler(PLUGIN_ID, 'createTrack', [{ name: 'T' }], 'scene-B');
      expect(mockNotifySceneChanged).toHaveBeenCalledWith('scene-B');
    });

    it('error from host method propagates correctly', async () => {
      (mockHost.createTrack as MockFn).mockRejectedValueOnce(new Error('Engine offline'));

      await expect(
        invokeHandler(PLUGIN_ID, 'createTrack', [{ name: 'Fail' }], 'scene-1')
      ).rejects.toThrow('Engine offline');
    });

    // S-349: Electron passes only an Error's message across invoke, so a thrown PluginError lost its code and
    // details on the way to the plugin. It now answers as an envelope the renderer host turns back into one.
    it('S-349: a PluginError answers as an envelope carrying its code, message and details', async () => {
      const { PluginError } = await import('../../shared/types/plugin-sdk.types');
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      (mockHost.createTrack as MockFn).mockRejectedValueOnce(
        new PluginError('ENGINE_ERROR', 'Audio is rendering right now', { reason: 'RENDER_IN_PROGRESS', retryable: true })
      );

      await expect(invokeHandler(PLUGIN_ID, 'createTrack', [{ name: 'Fail' }], 'scene-1')).resolves.toEqual({
        __sasPluginError: {
          code: 'ENGINE_ERROR',
          message: 'Audio is rendering right now',
          details: { reason: 'RENDER_IN_PROGRESS', retryable: true },
        },
      });
      // The main log keeps one clean line (Electron no longer logs the throw).
      expect(warn).toHaveBeenCalledWith(
        `[PluginHost] ${PLUGIN_ID}.createTrack failed: ENGINE_ERROR: Audio is rendering right now`
      );
      warn.mockRestore();
    });
  });

  // ── Per-plugin serialization + slow-method allow-list ────────────────
  //
  // State-touching methods (createTrack, adoptSceneTracks, etc.) are
  // serialized per-plugin so the host's `_activeSceneId` cannot be flipped
  // underneath an in-flight method body. Without that, an `adoptSceneTracks`
  // for the active scene racing with a stale-closure `adoptSceneTracks` for
  // the previous scene clobbers each other's `ownedTrackIds`, surfacing as
  // tracks-from-one-scene appearing in another scene's panel.
  //
  // Methods in UNLOCKED_METHODS (generateWithLLM, generateWithLLMTools,
  // classifyPresetCategory) are pure LLM proxies that don't touch host
  // state. They hold the lock only for the prelude so a slow generation
  // cannot block a fast `createTrack` on the same plugin.

  // Flush both microtasks and the macrotask queue so the dynamic
  // `import('../music-engine/services/project-binding-service')` inside
  // the handler completes before we inspect ordering. setTimeout(0) hops
  // off the microtask queue; the loop pumps several times so deeply
  // chained `.then()`s still resolve.
  const flushAll = async (): Promise<void> => {
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 0));
    }
  };

  describe('per-plugin invoke serialization', () => {
    it('serializes concurrent state-touching methods on the same plugin', async () => {
      const events: string[] = [];
      let resolveFirst!: (v: { id: string; name: string }) => void;
      let resolveSecond!: (v: { id: string; name: string }) => void;
      const firstPromise = new Promise<{ id: string; name: string }>((r) => { resolveFirst = r; });
      const secondPromise = new Promise<{ id: string; name: string }>((r) => { resolveSecond = r; });

      (mockHost.createTrack as MockFn)
        .mockImplementationOnce(async () => { events.push('first:start'); const v = await firstPromise; events.push('first:end'); return v; })
        .mockImplementationOnce(async () => { events.push('second:start'); const v = await secondPromise; events.push('second:end'); return v; });

      const p1 = invokeHandler(PLUGIN_ID, 'createTrack', [{ name: 'A' }], 'scene-1');
      const p2 = invokeHandler(PLUGIN_ID, 'createTrack', [{ name: 'B' }], 'scene-2');

      // Let everything reach its first await; the second call must be queued.
      await flushAll();
      expect(events).toEqual(['first:start']);

      resolveFirst({ id: 't1', name: 'A' });
      await p1;
      await flushAll();
      expect(events).toEqual(['first:start', 'first:end', 'second:start']);

      resolveSecond({ id: 't2', name: 'B' });
      await p2;
      expect(events).toEqual(['first:start', 'first:end', 'second:start', 'second:end']);
    });

    it('lets generateWithLLM (allow-listed) overlap with createTrack on the same plugin', async () => {
      // generateWithLLM is in UNLOCKED_METHODS: a slow LLM round-trip must
      // not block "+ Add" clicks. The createTrack call should reach its
      // body before the generation resolves.
      const events: string[] = [];
      let resolveLLM!: (v: { content: string }) => void;
      const llmPromise = new Promise<{ content: string }>((r) => { resolveLLM = r; });

      (mockHost.generateWithLLM as MockFn).mockImplementationOnce(async () => {
        events.push('llm:start');
        const v = await llmPromise;
        events.push('llm:end');
        return v;
      });
      (mockHost.createTrack as MockFn).mockImplementationOnce(async () => {
        events.push('create:start');
        events.push('create:end');
        return { id: 't1', name: 'A' };
      });

      const pLlm = invokeHandler(PLUGIN_ID, 'generateWithLLM', [{ prompt: 'p' }], 'scene-1');
      const pCreate = invokeHandler(PLUGIN_ID, 'createTrack', [{ name: 'A' }], 'scene-1');

      await flushAll();
      // generateWithLLM started; createTrack also reached its body without waiting.
      expect(events).toContain('llm:start');
      expect(events).toContain('create:end');
      // The slow LLM hasn't resolved yet — proving overlap.
      expect(events).not.toContain('llm:end');

      resolveLLM({ content: 'done' });
      await Promise.all([pLlm, pCreate]);
      expect(events).toContain('llm:end');
    });

    it('lets composeScene (allow-listed) overlap with adoptSceneTracks on the same plugin', async () => {
      // Regression: composeScene runs ~60s (N sequential LLM MIDI generations).
      // The synth panel reloads tracks incrementally as each placeholder flips
      // to 'completed' (SynthGeneratorPanel.tsx loadTracks(true) →
      // host.adoptSceneTracks/host.getPluginTracks). Without unlocking
      // composeScene, those reloads queued behind it and drained only after
      // composition finished — so every placeholder's loading bar stayed
      // visible until the very end instead of disappearing one-by-one.
      const events: string[] = [];
      let resolveCompose!: (v: { success: boolean; tracksCreated: number }) => void;
      const composePromise = new Promise<{ success: boolean; tracksCreated: number }>((r) => { resolveCompose = r; });

      (mockHost.composeScene as MockFn).mockImplementationOnce(async () => {
        events.push('compose:start');
        const v = await composePromise;
        events.push('compose:end');
        return v;
      });
      (mockHost.adoptSceneTracks as MockFn).mockImplementationOnce(async () => {
        events.push('adopt:start');
        events.push('adopt:end');
        return [];
      });

      const pCompose = invokeHandler(PLUGIN_ID, 'composeScene', [{ contractPrompt: 'lofi' }], 'scene-1');
      const pAdopt = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [], 'scene-1');

      await flushAll();
      // composeScene started; adoptSceneTracks also reached its body without waiting.
      expect(events).toContain('compose:start');
      expect(events).toContain('adopt:end');
      // The slow compose hasn't resolved yet — proving overlap.
      expect(events).not.toContain('compose:end');

      resolveCompose({ success: true, tracksCreated: 3 });
      await Promise.all([pCompose, pAdopt]);
      expect(events).toContain('compose:end');
    });

    it('S-221: state-free reads (readTextFile, isAnySoloActive) never wait behind a long locked call — and never sync the scene', async () => {
      // S-219: the instrument panel's library-scan reads and solo checks waited 3–23 s behind one
      // adoptSceneTracks on the same plugin chain. They touch no per-call host state: no chain at all.
      const events: string[] = [];
      let resolveAdopt!: (v: unknown[]) => void;
      const adoptPromise = new Promise<unknown[]>((r) => { resolveAdopt = r; });
      (mockHost.adoptSceneTracks as MockFn).mockImplementationOnce(async () => {
        events.push('adopt:start');
        const v = await adoptPromise;
        events.push('adopt:end');
        return v;
      });
      (mockHost.readTextFile as MockFn).mockImplementationOnce(async () => {
        events.push('read');
        return '{"version":"3"}';
      });
      (mockHost.isAnySoloActive as MockFn).mockImplementationOnce(async () => {
        events.push('solo');
        return true;
      });
      (mockHost._setActiveSceneId as MockFn).mockClear();

      const pAdopt = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [], 'scene-1');
      await flushAll();
      const read = await invokeHandler(PLUGIN_ID, 'readTextFile', ['/packs/inst/a/manifest.json'], 'scene-2');
      const solo = await invokeHandler(PLUGIN_ID, 'isAnySoloActive', [], 'scene-2');
      expect(read).toBe('{"version":"3"}');
      expect(solo).toBe(true);
      expect(events).toEqual(['adopt:start', 'read', 'solo']); // both ran while adopt still holds the chain
      // No prelude: the scene the reads were sent with never repointed the host mid-adoption.
      expect((mockHost._setActiveSceneId as MockFn).mock.calls.map((c) => c[0])).toEqual(['scene-1']);

      resolveAdopt([]);
      await pAdopt;
      expect(events).toEqual(['adopt:start', 'read', 'solo', 'adopt:end']);
    });

    it('S-238: the ❄ badge probe (getTrackFreezeState) never waits behind a long adoption — and never syncs the scene', async () => {
      // 10-04: every Loops / panel row's freeze probe queued ~2 s behind adoptSceneTracks at project
      // load. It reads only persisted freeze rows (a freeze writes its row in one transaction at the end).
      const events: string[] = [];
      let resolveAdopt!: (v: unknown[]) => void;
      const adoptPromise = new Promise<unknown[]>((r) => { resolveAdopt = r; });
      (mockHost.adoptSceneTracks as MockFn).mockImplementationOnce(async () => {
        events.push('adopt:start');
        const v = await adoptPromise;
        events.push('adopt:end');
        return v;
      });
      (mockHost.getTrackFreezeState as MockFn).mockImplementationOnce(async () => {
        events.push('freeze-probe');
        return { frozen: true, freezable: true };
      });
      (mockHost._setActiveSceneId as MockFn).mockClear();

      const pAdopt = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [], 'scene-1');
      await flushAll();
      const state = await invokeHandler(PLUGIN_ID, 'getTrackFreezeState', ['eng-7'], 'scene-2');
      expect(state).toEqual({ frozen: true, freezable: true });
      expect(events).toEqual(['adopt:start', 'freeze-probe']);
      expect((mockHost._setActiveSceneId as MockFn).mock.calls.map((c) => c[0])).toEqual(['scene-1']);

      resolveAdopt([]);
      await pAdopt;
      expect(events).toEqual(['adopt:start', 'freeze-probe', 'adopt:end']);
    });

    describe('S-238: repeated adoptSceneTracks asks coalesce', () => {
      afterEach(() => {
        (mockHost.adoptSceneTracks as MockFn).mockReset();
        (mockHost.adoptSceneTracks as MockFn).mockResolvedValue([]);
      });

      /** A held first adoption (running), then whatever the test asks behind it. */
      const holdFirstAdoption = (events: string[]): { release: () => void } => {
        let release!: () => void;
        const gate = new Promise<void>((r) => { release = r; });
        (mockHost.adoptSceneTracks as MockFn).mockReset();
        (mockHost.adoptSceneTracks as MockFn)
          .mockImplementationOnce(async () => { events.push('adopt#1'); await gate; return ['first']; })
          .mockImplementation(async () => { events.push('adopt#n'); return ['fresh']; });
        return { release: () => release() };
      };

      it('asks for the same scene while one waits → ONE more run answers them all (a running one is never joined)', async () => {
        const events: string[] = [];
        const first = holdFirstAdoption(events);
        const p1 = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [], 'scene-1');
        await flushAll(); // #1 is running
        const p2 = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [], 'scene-1'); // waits behind #1
        const p3 = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [], 'scene-1'); // joins #2
        const p4 = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [], 'scene-1'); // joins #2
        first.release();
        expect(await p1).toEqual(['first']);
        expect(await Promise.all([p2, p3, p4])).toEqual([['fresh'], ['fresh'], ['fresh']]);
        expect(mockHost.adoptSceneTracks).toHaveBeenCalledTimes(2);
        expect(events).toEqual(['adopt#1', 'adopt#n']);
      });

      it('never joins across a call asked in between (createTrack between two asks → the later ask runs after it)', async () => {
        const events: string[] = [];
        const first = holdFirstAdoption(events);
        (mockHost.createTrack as MockFn).mockImplementationOnce(async () => { events.push('create'); return { id: 't9', name: 'New' }; });
        const p1 = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [], 'scene-1');
        await flushAll();
        const p2 = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [], 'scene-1');
        const pc = invokeHandler(PLUGIN_ID, 'createTrack', [{ name: 'New' }], 'scene-1');
        const p3 = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [], 'scene-1');
        first.release();
        await Promise.all([p1, p2, pc, p3]);
        expect(events).toEqual(['adopt#1', 'adopt#n', 'create', 'adopt#n']);
      });

      it('other args are never joined (S-254: another scene with the SAME args retargets instead — below)', async () => {
        const events: string[] = [];
        const first = holdFirstAdoption(events);
        const p1 = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [], 'scene-1');
        await flushAll();
        const p2 = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [], 'scene-1');
        const p3 = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [], 'scene-2'); // retargets p2 (S-254)
        const p4 = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [{ force: true }], 'scene-2'); // other args: its own run
        first.release();
        await Promise.all([p1, p2, p3, p4]);
        expect(mockHost.adoptSceneTracks).toHaveBeenCalledTimes(3);
      });

      describe('S-254: a waiting adoption follows the LATEST scene (the panels\' A→B→A→B after a switch)', () => {
        /** The scene the host was set to when each adoption body ran. */
        const scenesAdopted = (): string[] =>
          (mockHost._setActiveSceneId as MockFn).mock.calls.map((c) => String(c[0]));

        it('B waiting, then A, then B: ONE more adoption runs — for B — and every asker gets its answer', async () => {
          const events: string[] = [];
          const first = holdFirstAdoption(events);
          const p1 = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [], 'scene-A'); // running when the user switches
          await flushAll();
          (mockHost._setActiveSceneId as MockFn).mockClear();
          const pB = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [], 'scene-B');
          const pA = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [], 'scene-A'); // the stale middle ask
          const pB2 = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [], 'scene-B');
          first.release();
          await p1;
          expect(await Promise.all([pB, pA, pB2])).toEqual([['fresh'], ['fresh'], ['fresh']]);
          expect(mockHost.adoptSceneTracks).toHaveBeenCalledTimes(2);
          expect(scenesAdopted()).toEqual(['scene-B']); // never flipped back to A
        });

        it('a running adoption is never retargeted: an ask for another scene queues its own run', async () => {
          const events: string[] = [];
          const first = holdFirstAdoption(events);
          const p1 = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [], 'scene-A');
          await flushAll();
          (mockHost._setActiveSceneId as MockFn).mockClear();
          const pB = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [], 'scene-B');
          first.release();
          expect(await p1).toEqual(['first']);
          expect(await pB).toEqual(['fresh']);
          expect(scenesAdopted()).toEqual(['scene-B']);
        });

        it('a call asked in between pins the order: no retarget across it', async () => {
          const events: string[] = [];
          const first = holdFirstAdoption(events);
          (mockHost.createTrack as MockFn).mockImplementationOnce(async () => { events.push('create'); return { id: 't9', name: 'New' }; });
          const p1 = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [], 'scene-A');
          await flushAll();
          const pB = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [], 'scene-B');
          const pc = invokeHandler(PLUGIN_ID, 'createTrack', [{ name: 'New' }], 'scene-B');
          const pA = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [], 'scene-A');
          first.release();
          await Promise.all([p1, pB, pc, pA]);
          expect(events).toEqual(['adopt#1', 'adopt#n', 'create', 'adopt#n']);
        });

        it('a system ask that leaves the scene untouched (undefined) never retargets a renderer ask', async () => {
          const events: string[] = [];
          const first = holdFirstAdoption(events);
          const p1 = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [], 'scene-A');
          await flushAll();
          const pB = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [], 'scene-B');
          const pSys = invokeHandler(PLUGIN_ID, 'adoptSceneTracks', [], undefined);
          first.release();
          await Promise.all([p1, pB, pSys]);
          expect(mockHost.adoptSceneTracks).toHaveBeenCalledTimes(3);
        });
      });
    });

    it('serializes the prelude so notifySceneChanged dispatches in order', async () => {
      // Two invokes with DIFFERENT scene IDs back-to-back. Each prelude
      // updates `lastNotifiedSceneId` and dispatches `notifySceneChanged`;
      // the serialization guarantees the second prelude sees the first's
      // write (so distinct-scene-id detection is consistent).
      await invokeHandler(PLUGIN_ID, 'createTrack', [{ name: 'A' }], 'scene-A');
      await invokeHandler(PLUGIN_ID, 'createTrack', [{ name: 'B' }], 'scene-B');

      expect(mockNotifySceneChanged.mock.calls.map((c) => c[0])).toEqual(['scene-A', 'scene-B']);
    });

    it('does NOT serialize invokes across different plugins', async () => {
      const events: string[] = [];
      const otherCreateTrack = jest.fn() as MockFn;
      const otherHost: Record<string, unknown> = { ...mockHost, createTrack: otherCreateTrack };
      mockRegistryGet.mockImplementation((pid: unknown) => ({
        host: pid === 'plugin-A' ? mockHost : otherHost,
      }));

      let resolveA!: (v: { id: string; name: string }) => void;
      let resolveB!: (v: { id: string; name: string }) => void;
      const aPromise = new Promise<{ id: string; name: string }>((r) => { resolveA = r; });
      const bPromise = new Promise<{ id: string; name: string }>((r) => { resolveB = r; });

      (mockHost.createTrack as MockFn).mockImplementationOnce(async () => { events.push('A:start'); const v = await aPromise; events.push('A:end'); return v; });
      otherCreateTrack.mockImplementationOnce(async () => { events.push('B:start'); const v = await bPromise; events.push('B:end'); return v; });

      const pA = invokeHandler('plugin-A', 'createTrack', [{ name: 'A' }], 'scene-1');
      const pB = invokeHandler('plugin-B', 'createTrack', [{ name: 'B' }], 'scene-1');

      await flushAll();
      // Both started without waiting on each other.
      expect(events.sort()).toEqual(['A:start', 'B:start']);

      resolveA({ id: 'tA', name: 'A' });
      resolveB({ id: 'tB', name: 'B' });
      await Promise.all([pA, pB]);
    });

    it('a failing invoke does not block subsequent invokes on the same plugin', async () => {
      (mockHost.createTrack as MockFn)
        .mockRejectedValueOnce(new Error('First boom'))
        .mockResolvedValueOnce({ id: 't2', name: 'B' });

      const p1 = invokeHandler(PLUGIN_ID, 'createTrack', [{ name: 'A' }], 'scene-1');
      const p2 = invokeHandler(PLUGIN_ID, 'createTrack', [{ name: 'B' }], 'scene-1');

      await expect(p1).rejects.toThrow('First boom');
      await expect(p2).resolves.toEqual({ id: 't2', name: 'B' });
    });
  });

  // ── P. pluginHost:subscribe ────────────────────────────────────────

  describe('pluginHost:subscribe', () => {
    it('subscribes to trackStateChange event', async () => {
      await subscribeHandler(PLUGIN_ID, 'trackStateChange');

      expect(mockHost.onTrackStateChange as MockFn).toHaveBeenCalledTimes(1);
      expect(typeof (mockHost.onTrackStateChange as MockFn).mock.calls[0][0]).toBe('function');
    });

    it('subscribes to transportEvent event', async () => {
      await subscribeHandler(PLUGIN_ID, 'transportEvent');

      expect(mockHost.onTransportEvent as MockFn).toHaveBeenCalledTimes(1);
      expect(typeof (mockHost.onTransportEvent as MockFn).mock.calls[0][0]).toBe('function');
    });

    it('subscribes to sceneChange event', async () => {
      await subscribeHandler(PLUGIN_ID, 'sceneChange');

      expect(mockHost.onSceneChange as MockFn).toHaveBeenCalledTimes(1);
      expect(typeof (mockHost.onSceneChange as MockFn).mock.calls[0][0]).toBe('function');
    });

    it('subscribes to deckBoundary event', async () => {
      await subscribeHandler(PLUGIN_ID, 'deckBoundary');

      expect(mockHost.onDeckBoundary as MockFn).toHaveBeenCalledTimes(1);
      expect(typeof (mockHost.onDeckBoundary as MockFn).mock.calls[0][0]).toBe('function');
    });

    it('subscribes to composeProgress event', async () => {
      await subscribeHandler(PLUGIN_ID, 'composeProgress');

      expect(mockHost.onComposeProgress as MockFn).toHaveBeenCalledTimes(1);
      expect(typeof (mockHost.onComposeProgress as MockFn).mock.calls[0][0]).toBe('function');
    });

    it('subscribes to engineReady event', async () => {
      await subscribeHandler(PLUGIN_ID, 'engineReady');

      expect(mockHost.onEngineReady as MockFn).toHaveBeenCalledTimes(1);
      expect(typeof (mockHost.onEngineReady as MockFn).mock.calls[0][0]).toBe('function');
    });

    it('does NOT subscribe for unknown event name and warns', async () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

      await subscribeHandler(PLUGIN_ID, 'bogusEvent');

      expect(warnSpy).toHaveBeenCalledWith('[PluginHostIPC] Unknown event: bogusEvent');

      // None of the event subscription methods should have been called
      expect(mockHost.onTrackStateChange as MockFn).not.toHaveBeenCalled();
      expect(mockHost.onTransportEvent as MockFn).not.toHaveBeenCalled();
      expect(mockHost.onSceneChange as MockFn).not.toHaveBeenCalled();
      expect(mockHost.onDeckBoundary as MockFn).not.toHaveBeenCalled();
      expect(mockHost.onComposeProgress as MockFn).not.toHaveBeenCalled();
      expect(mockHost.onEngineReady as MockFn).not.toHaveBeenCalled();

      warnSpy.mockRestore();
    });
  });

  // ── Q. Unsubscribe & cleanup ──────────────────────────────────────

  describe('unsubscribe and cleanup', () => {
    it('unsubscribe calls the unsub function returned by subscribe', async () => {
      const unsubFn = jest.fn() as MockFn;
      (mockHost.onTrackStateChange as MockFn).mockReturnValueOnce(unsubFn);

      await subscribeHandler(PLUGIN_ID, 'trackStateChange');
      await unsubscribeHandler(PLUGIN_ID, 'trackStateChange');

      expect(unsubFn).toHaveBeenCalledTimes(1);
    });

    it('unsubscribe is a no-op for non-existent subscription (does not throw)', async () => {
      // Should not throw even though nothing is subscribed with this key
      await expect(
        unsubscribeHandler('nonexistent-plugin', 'trackStateChange')
      ).resolves.toBeUndefined();
    });

    it('cleanupPluginHostSubscriptions clears all subscriptions', async () => {
      const unsubTrack = jest.fn() as MockFn;
      const unsubTransport = jest.fn() as MockFn;

      (mockHost.onTrackStateChange as MockFn).mockReturnValueOnce(unsubTrack);
      (mockHost.onTransportEvent as MockFn).mockReturnValueOnce(unsubTransport);

      await subscribeHandler(PLUGIN_ID, 'trackStateChange');
      await subscribeHandler(PLUGIN_ID, 'transportEvent');

      cleanupPluginHostSubscriptions();

      expect(unsubTrack).toHaveBeenCalledTimes(1);
      expect(unsubTransport).toHaveBeenCalledTimes(1);

      // After cleanup, calling unsubscribe again should be a no-op
      // (subscriptions already cleaned up)
      await unsubscribeHandler(PLUGIN_ID, 'trackStateChange');
      expect(unsubTrack).toHaveBeenCalledTimes(1); // still 1, not called again
    });
  });
});
