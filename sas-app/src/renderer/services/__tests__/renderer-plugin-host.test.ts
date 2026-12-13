import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

const mockInvoke = jest.fn() as MockFn;
const mockSubscribe = jest.fn() as MockFn;

// Set up window.electronAPI mock before importing RendererPluginHost.
// jsdom provides `window` already so we just attach our mock to it.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(window as any).electronAPI = {
  pluginHost: {
    invoke: mockInvoke,
    subscribe: mockSubscribe,
  },
};

import { RendererPluginHost, _resetPlatformToastThrottleForTests } from '../renderer-plugin-host';
import { PluginError as SdkPluginError, type PluginErrorCode as SdkPluginErrorCode } from '@signalsandsorcery/plugin-sdk';
import { encodePluginErrorForIpc } from '../../../shared/plugin-error-ipc';

describe('RendererPluginHost', () => {
  // ======================================================================
  // R. IPC Proxy Verification
  // ======================================================================
  describe('IPC Proxy Methods', () => {
    let host: RendererPluginHost;

    beforeEach(() => {
      mockInvoke.mockReset();
      mockSubscribe.mockReset();
      mockInvoke.mockResolvedValue(undefined);
      host = new RendererPluginHost('@signalsandsorcery/test-plugin');
    });

    it('createTrack() calls invoke with correct args', async () => {
      mockInvoke.mockResolvedValueOnce({ id: 'track-1', name: 'Test', dbId: 'db-1' });
      const result = await host.createTrack({ name: 'Test' });
      expect(mockInvoke).toHaveBeenCalledWith(
        '@signalsandsorcery/test-plugin', 'createTrack', [{ name: 'Test' }], null
      );
      expect(result).toEqual({ id: 'track-1', name: 'Test', dbId: 'db-1' });
    });

    it('deleteTrack() calls invoke with correct args', async () => {
      mockInvoke.mockResolvedValueOnce(undefined);
      await host.deleteTrack('track-1');
      expect(mockInvoke).toHaveBeenCalledWith(
        '@signalsandsorcery/test-plugin', 'deleteTrack', ['track-1'], null
      );
    });

    it('getSamplePackInfo() proxies to the host registry and returns its metadata', async () => {
      const info = {
        packId: 'sas-instrument-pack',
        displayName: 'Instrument Sample Library',
        description: '28 categories, ~5,475 instruments',
        sizeBytes: 28_547_320_229,
      };
      mockInvoke.mockResolvedValueOnce(info);
      const result = await host.getSamplePackInfo('sas-instrument-pack');
      expect(mockInvoke).toHaveBeenCalledWith(
        '@signalsandsorcery/test-plugin', 'getSamplePackInfo', ['sas-instrument-pack'], null
      );
      expect(result).toEqual(info);
    });

    it('getPluginTracks() calls invoke with correct args', async () => {
      const tracks = [{ id: 't1', name: 'Track 1', dbId: 'db-1' }];
      mockInvoke.mockResolvedValueOnce(tracks);
      const result = await host.getPluginTracks();
      expect(mockInvoke).toHaveBeenCalledWith(
        '@signalsandsorcery/test-plugin', 'getPluginTracks', [], null
      );
      expect(result).toEqual(tracks);
    });

    it('adoptSceneTracks() calls invoke with correct args', async () => {
      const adopted = [{ id: 't2', name: 'Adopted', dbId: 'db-2' }];
      mockInvoke.mockResolvedValueOnce(adopted);
      const result = await host.adoptSceneTracks();
      expect(mockInvoke).toHaveBeenCalledWith(
        '@signalsandsorcery/test-plugin', 'adoptSceneTracks', [], null
      );
      expect(result).toEqual(adopted);
    });

    it('setTrackMute() calls invoke with correct args', async () => {
      mockInvoke.mockResolvedValueOnce(undefined);
      await host.setTrackMute('t1', true);
      expect(mockInvoke).toHaveBeenCalledWith(
        '@signalsandsorcery/test-plugin', 'setTrackMute', ['t1', true], null
      );
    });

    it('setTrackVolume() calls invoke with correct args', async () => {
      mockInvoke.mockResolvedValueOnce(undefined);
      await host.setTrackVolume('t1', 0.5);
      expect(mockInvoke).toHaveBeenCalledWith(
        '@signalsandsorcery/test-plugin', 'setTrackVolume', ['t1', 0.5], null
      );
    });

    it('setTrackPan() calls invoke with correct args', async () => {
      mockInvoke.mockResolvedValueOnce(undefined);
      await host.setTrackPan('t1', -0.3);
      expect(mockInvoke).toHaveBeenCalledWith(
        '@signalsandsorcery/test-plugin', 'setTrackPan', ['t1', -0.3], null
      );
    });

    it('setTrackSolo() calls invoke with correct args', async () => {
      mockInvoke.mockResolvedValueOnce(undefined);
      await host.setTrackSolo('t1', true);
      expect(mockInvoke).toHaveBeenCalledWith(
        '@signalsandsorcery/test-plugin', 'setTrackSolo', ['t1', true], null
      );
    });

    it('setTrackName() calls invoke with correct args', async () => {
      mockInvoke.mockResolvedValueOnce(undefined);
      await host.setTrackName('t1', 'New Name');
      expect(mockInvoke).toHaveBeenCalledWith(
        '@signalsandsorcery/test-plugin', 'setTrackName', ['t1', 'New Name'], null
      );
    });

    it('writeMidiClip() calls invoke with correct args', async () => {
      const clip = { startTime: 0, endTime: 4, tempo: 120, notes: [] };
      const writeResult = { notesInserted: 0, bars: 1 };
      mockInvoke.mockResolvedValueOnce(writeResult);
      const result = await host.writeMidiClip('t1', clip);
      expect(mockInvoke).toHaveBeenCalledWith(
        '@signalsandsorcery/test-plugin', 'writeMidiClip', ['t1', clip], null
      );
      expect(result).toEqual(writeResult);
    });

    it('clearMidi() calls invoke with correct args', async () => {
      mockInvoke.mockResolvedValueOnce(undefined);
      await host.clearMidi('t1');
      expect(mockInvoke).toHaveBeenCalledWith(
        '@signalsandsorcery/test-plugin', 'clearMidi', ['t1'], null
      );
    });

    it('readMidiNotes() calls invoke with correct args and returns the result', async () => {
      const readResult = {
        clips: [{ startTime: 0, endTime: 8, notes: [
          { pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100, channel: 0 },
        ] }],
      };
      mockInvoke.mockResolvedValueOnce(readResult);
      const result = await host.readMidiNotes!('t1');
      expect(mockInvoke).toHaveBeenCalledWith(
        '@signalsandsorcery/test-plugin', 'readMidiNotes', ['t1'], null
      );
      expect(result).toEqual(readResult);
    });

    it('readMidiNotes() threads activeSceneId through invoke', async () => {
      host._setActiveSceneId('scene-7');
      mockInvoke.mockResolvedValueOnce({ clips: [] });
      await host.readMidiNotes!('t1');
      expect(mockInvoke).toHaveBeenCalledWith(
        '@signalsandsorcery/test-plugin', 'readMidiNotes', ['t1'], 'scene-7'
      );
    });

    it('exposes readMidiNotes as a function (two-copy drift guard)', () => {
      // The SDK + app copies of the PluginHost interface are hand-maintained;
      // a missing proxy here means a panel's `typeof host.readMidiNotes` guard
      // silently degrades the Edit tab to an empty editor.
      expect(typeof host.readMidiNotes).toBe('function');
    });

    it('postProcessMidi() calls invoke with correct args', async () => {
      const notes = [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 }];
      const opts = { quantize: true };
      mockInvoke.mockResolvedValueOnce(notes);
      const result = await host.postProcessMidi(notes, opts);
      expect(mockInvoke).toHaveBeenCalledWith(
        '@signalsandsorcery/test-plugin', 'postProcessMidi', [notes, opts], null
      );
      expect(result).toEqual(notes);
    });

    it('httpRequest() calls invoke with correct args', async () => {
      const response = { status: 200, statusText: 'OK', headers: {}, body: '{}' };
      mockInvoke.mockResolvedValueOnce(response);
      const opts = { url: 'https://example.com' };
      const result = await host.httpRequest(opts);
      expect(mockInvoke).toHaveBeenCalledWith(
        '@signalsandsorcery/test-plugin', 'httpRequest', [opts], null
      );
      expect(result).toEqual(response);
    });

    it('loadSynthPlugin() calls invoke with correct args', async () => {
      mockInvoke.mockResolvedValueOnce(0);
      const result = await host.loadSynthPlugin('t1', 'Surge XT');
      expect(mockInvoke).toHaveBeenCalledWith(
        '@signalsandsorcery/test-plugin', 'loadSynthPlugin', ['t1', 'Surge XT'], null
      );
      expect(result).toBe(0);
    });

    it('getMusicalContext() passes activeSceneId in invoke call', async () => {
      host._setActiveSceneId('scene-42');
      const context = {
        key: 'C', mode: 'major', bpm: 120, bars: 4,
        genre: null, timeSignature: '4/4', chordProgression: [],
      };
      mockInvoke.mockResolvedValueOnce(context);
      const result = await host.getMusicalContext();
      expect(mockInvoke).toHaveBeenCalledWith(
        '@signalsandsorcery/test-plugin', 'getMusicalContext', [], 'scene-42'
      );
      expect(result).toEqual(context);
    });
  });

  // ======================================================================
  // S. RendererSettingsStore
  // ======================================================================
  describe('RendererSettingsStore', () => {
    beforeEach(() => {
      mockInvoke.mockReset();
      mockSubscribe.mockReset();
      mockInvoke.mockResolvedValue(undefined);
    });

    it('get() returns default when key is missing', () => {
      const host = new RendererPluginHost('test');
      expect(host.settings.get('missing', 42)).toBe(42);
    });

    it('set() updates cache and fires IPC', () => {
      const host = new RendererPluginHost('test');
      host.settings.set('key', 'value');
      expect(host.settings.get('key', '')).toBe('value');
      expect(mockInvoke).toHaveBeenCalledWith('test', 'settings.set', ['key', 'value']);
    });

    it('getAll() returns a copy of the cache', () => {
      const host = new RendererPluginHost('test');
      host.settings.set('a', 1);
      const all = host.settings.getAll();
      expect(all).toEqual({ a: 1 });
      // Verify it is a copy, not the same reference
      all['b'] = 2;
      expect(host.settings.getAll()).not.toHaveProperty('b');
    });

    it('onChange() fires on set, unsub stops it', () => {
      const host = new RendererPluginHost('test');
      const listener = jest.fn();
      const unsub = host.settings.onChange(listener);
      host.settings.set('x', 'y');
      expect(listener).toHaveBeenCalledWith('x', 'y');
      unsub();
      host.settings.set('a', 'b');
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('init() calls _loadFromMain which populates cache', async () => {
      mockInvoke.mockResolvedValueOnce({ theme: 'dark', volume: 0.8 });
      const host = new RendererPluginHost('test');
      await host.init();
      expect(host.settings.get('theme', '')).toBe('dark');
      expect(host.settings.get('volume', 0)).toBe(0.8);
    });
  });

  // ======================================================================
  // T. Event Subscriptions
  // ======================================================================
  describe('Event Subscriptions', () => {
    beforeEach(() => {
      mockInvoke.mockReset();
      mockSubscribe.mockReset();
      mockInvoke.mockResolvedValue(undefined);
    });

    it('onTransportEvent() calls subscribe with "transportEvent"', () => {
      const unsub = jest.fn();
      mockSubscribe.mockReturnValueOnce(unsub);
      const host = new RendererPluginHost('test');
      const listener = jest.fn();
      const result = host.onTransportEvent(listener);
      expect(mockSubscribe).toHaveBeenCalledWith(
        'test', 'transportEvent', expect.any(Function)
      );
      expect(typeof result).toBe('function');
    });

    it('onTrackStateChange() calls subscribe with "trackStateChange"', () => {
      mockSubscribe.mockReturnValueOnce(jest.fn());
      const host = new RendererPluginHost('test');
      host.onTrackStateChange(jest.fn());
      expect(mockSubscribe).toHaveBeenCalledWith(
        'test', 'trackStateChange', expect.any(Function)
      );
    });

    it('onSceneChange() calls subscribe with "sceneChange"', () => {
      mockSubscribe.mockReturnValueOnce(jest.fn());
      const host = new RendererPluginHost('test');
      host.onSceneChange(jest.fn());
      expect(mockSubscribe).toHaveBeenCalledWith(
        'test', 'sceneChange', expect.any(Function)
      );
    });

    it('onDeckBoundary() calls subscribe with "deckBoundary"', () => {
      mockSubscribe.mockReturnValueOnce(jest.fn());
      const host = new RendererPluginHost('test');
      host.onDeckBoundary(jest.fn());
      expect(mockSubscribe).toHaveBeenCalledWith(
        'test', 'deckBoundary', expect.any(Function)
      );
    });
  });

  // ======================================================================
  // V. handlePlatformError Auto-Toast
  // ======================================================================
  // S-349: these used to mock invoke REJECTING with a `{code}` object — which Electron never delivers (only an
  // Error's message crosses ipcMain.handle), so the toasts could not fire in the app. They now go through the
  // codec: main answers a PluginError with an envelope, the host throws the SDK's PluginError and toasts.
  describe('handlePlatformError Auto-Toast', () => {
    let host: RendererPluginHost;
    let showToastSpy: MockFn;

    /** What main's pluginHost:invoke now answers when the host method threw this PluginError. */
    function hostThrew(code: string, message: string, details?: Record<string, unknown>): unknown {
      return encodePluginErrorForIpc(new SdkPluginError(code as SdkPluginErrorCode, message, details));
    }

    beforeEach(() => {
      mockInvoke.mockReset();
      mockSubscribe.mockReset();
      mockInvoke.mockResolvedValue(undefined);
      _resetPlatformToastThrottleForTests();
      host = new RendererPluginHost('@signalsandsorcery/toast-test');
      // Spy on showToast — it is a fire-and-forget invoke call
      showToastSpy = jest.fn() as MockFn;
      // Override showToast to capture calls
      host.showToast = showToastSpy;
    });

    it('shows warning toast and re-throws on LLM_BUDGET_EXCEEDED', async () => {
      mockInvoke.mockResolvedValueOnce(hostThrew('LLM_BUDGET_EXCEEDED', 'Daily token quota exhausted'));

      await expect(host.createTrack({ name: 'Fail' })).rejects.toThrow('Daily token quota exhausted');
      expect(showToastSpy).toHaveBeenCalledWith(
        'warning', 'Token Limit Reached', 'Daily token quota exhausted'
      );
    });

    it('shows error toast and re-throws on NOT_AUTHENTICATED', async () => {
      mockInvoke.mockResolvedValueOnce(hostThrew('NOT_AUTHENTICATED', 'User not logged in'));

      await expect(host.createTrack({ name: 'Fail' })).rejects.toThrow('User not logged in');
      expect(showToastSpy).toHaveBeenCalledWith(
        'error', 'Login Required', 'Please log in to use AI features.'
      );
    });

    it('shows error toast and re-throws on LLM_UNAVAILABLE', async () => {
      mockInvoke.mockResolvedValueOnce(hostThrew('LLM_UNAVAILABLE', 'Gateway unreachable'));

      await expect(host.createTrack({ name: 'Fail' })).rejects.toThrow('Gateway unreachable');
      expect(showToastSpy).toHaveBeenCalledWith(
        'error', 'AI Unavailable', 'Gateway unreachable'
      );
    });

    it('does NOT call showToast for regular errors (no code)', async () => {
      // An ordinary error still rejects, in Electron's real shape (message only).
      const error = new Error("Error invoking remote method 'pluginHost:invoke': Error: Some random engine error");
      mockInvoke.mockRejectedValueOnce(error);

      await expect(host.createTrack({ name: 'Fail' })).rejects.toBe(error);
      expect(showToastSpy).not.toHaveBeenCalled();
    });

    it('S-349: the plugin gets the SDK PluginError — instanceof, code and details — with the clean message', async () => {
      mockInvoke.mockResolvedValueOnce(
        hostThrew('ENGINE_ERROR', 'Audio is rendering right now', { reason: 'RENDER_IN_PROGRESS', retryable: true })
      );

      const caught = await host.createTrack({ name: 'Fail' }).then(
        () => null,
        (e: unknown) => e
      );
      expect(caught).toBeInstanceOf(SdkPluginError);
      expect(caught).toMatchObject({
        name: 'PluginError',
        code: 'ENGINE_ERROR',
        message: 'Audio is rendering right now',
        details: { reason: 'RENDER_IN_PROGRESS', retryable: true },
      });
      expect(showToastSpy).not.toHaveBeenCalled();
    });

    it('S-349: each platform toast shows at most once per code in 30 s (a failing panel or a retry loop)', async () => {
      const now = jest.spyOn(Date, 'now');
      try {
        now.mockReturnValue(1_000_000);
        mockInvoke.mockResolvedValueOnce(hostThrew('LLM_UNAVAILABLE', 'Gateway unreachable'));
        await expect(host.createTrack({ name: 'A' })).rejects.toThrow('Gateway unreachable');

        now.mockReturnValue(1_000_000 + 29_999);
        mockInvoke.mockResolvedValueOnce(hostThrew('LLM_UNAVAILABLE', 'Gateway unreachable'));
        await expect(host.createTrack({ name: 'B' })).rejects.toThrow('Gateway unreachable');
        expect(showToastSpy).toHaveBeenCalledTimes(1);

        now.mockReturnValue(1_000_000 + 30_000);
        mockInvoke.mockResolvedValueOnce(hostThrew('LLM_UNAVAILABLE', 'Gateway unreachable'));
        await expect(host.createTrack({ name: 'C' })).rejects.toThrow('Gateway unreachable');
        expect(showToastSpy).toHaveBeenCalledTimes(2);
      } finally {
        now.mockRestore();
      }
    });

    it('S-349: a host error on settings load leaves the defaults (the envelope is never read as settings)', async () => {
      mockInvoke.mockResolvedValueOnce(hostThrew('ENGINE_ERROR', 'settings unavailable'));
      await host.init();
      expect(host.settings.get('__sasPluginError', 'fallback')).toBe('fallback');
    });
  });

  // ======================================================================
  // W. Scene Composition Proxy
  // ======================================================================
  describe('Scene Composition Proxy', () => {
    let host: RendererPluginHost;

    beforeEach(() => {
      mockInvoke.mockReset();
      mockSubscribe.mockReset();
      mockInvoke.mockResolvedValue(undefined);
      host = new RendererPluginHost('@signalsandsorcery/compose-test');
    });

    it('composeScene() proxies to invoke with correct args', async () => {
      const composeResult = { success: true, tracksCreated: 5 };
      mockInvoke.mockResolvedValueOnce(composeResult);
      const options = { contractPrompt: 'Create a funky bass line' };
      const result = await host.composeScene(options);
      expect(mockInvoke).toHaveBeenCalledWith(
        '@signalsandsorcery/compose-test', 'composeScene', [options], null
      );
      expect(result).toEqual(composeResult);
    });

    it('onComposeProgress() subscribes via pluginHost.subscribe', () => {
      mockSubscribe.mockReturnValueOnce(jest.fn());
      const listener = jest.fn();
      host.onComposeProgress(listener);
      expect(mockSubscribe).toHaveBeenCalledWith(
        '@signalsandsorcery/compose-test', 'composeProgress', expect.any(Function)
      );
    });

    it('onEngineReady() subscribes via pluginHost.subscribe', () => {
      mockSubscribe.mockReturnValueOnce(jest.fn());
      const listener = jest.fn();
      host.onEngineReady(listener);
      expect(mockSubscribe).toHaveBeenCalledWith(
        '@signalsandsorcery/compose-test', 'engineReady', expect.any(Function)
      );
    });
  });

  // ======================================================================
  // U. Misc
  // ======================================================================
  describe('Misc', () => {
    beforeEach(() => {
      mockInvoke.mockReset();
      mockSubscribe.mockReset();
      mockInvoke.mockResolvedValue(undefined);
    });

    it('startTimer() returns stop fn that calls logMetric via invoke', () => {
      const host = new RendererPluginHost('test');
      const stop = host.startTimer('myOp');
      expect(typeof stop).toBe('function');
      stop();
      // logMetric is fire-and-forget — calls window.electronAPI.pluginHost.invoke directly
      // with 3 args: (pluginId, 'logMetric', [name, durationMs, metadata])
      expect(mockInvoke).toHaveBeenCalledWith(
        'test', 'logMetric', expect.arrayContaining(['myOp'])
      );
      // Verify the args array has the expected shape: [name, durationMs, undefined]
      const callArgs = mockInvoke.mock.calls.find(
        (c: unknown[]) => c[1] === 'logMetric'
      );
      expect(callArgs).toBeDefined();
      const argsArray = callArgs![2] as unknown[];
      expect(argsArray[0]).toBe('myOp');
      expect(typeof argsArray[1]).toBe('number');
      expect(argsArray[1]).toBeGreaterThanOrEqual(0);
    });

    it('_setActiveSceneId() updates local cache used in invoke calls', async () => {
      const host = new RendererPluginHost('test');
      host._setActiveSceneId('scene-42');
      expect(host.getActiveSceneId()).toBe('scene-42');
      mockInvoke.mockResolvedValueOnce([]);
      await host.getPluginTracks();
      expect(mockInvoke).toHaveBeenCalledWith(
        'test', 'getPluginTracks', [], 'scene-42'
      );
    });
  });
});
