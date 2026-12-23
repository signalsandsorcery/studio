// Modular browser-mode fallback namespaces & event hooks for window.electronAPI.
// Extracted from browserElectronApiShim.ts to avoid clashing with parallel feature
// modules (e.g. browserPluginState.ts, browserProjectPersistence.ts).
import { unsupportedOnWeb, unsupportedOnWebResult } from './unsupportedOnWeb';

export type FallbackUnsub = () => void;
const noopUnsub: FallbackUnsub = () => {};

export interface BrowserFallbackDeps {
  getAuthToken: () => Promise<string | null>;
  getTransportState: () => {
    playing: boolean;
    bpm: number;
    positionBeats: number;
    beatsPerBar?: number;
  };
  getActiveProjectId: () => string | null;
}

export function createArrangementFallback(transport?: {
  play?: () => unknown;
  stop?: () => unknown;
  seek?: (beats: number) => unknown;
  getTransportState?: () => { playing: boolean; bpm: number; positionBeats: number; beatsPerBar?: number };
}) {
  let clipboard: unknown = null;
  let activeMode = 'session';
  let loopEnabled = false;
  let loopStart = 0;
  let loopEnd = 4;
  let levelStreaming = false;
  let sceneGainsBypassed = false;
  const sceneGains: Record<string, number> = {};
  const listeners = new Set<(event: string, payload?: unknown) => void>();
  const emit = (event: string, payload?: unknown) => {
    listeners.forEach((cb) => {
      try {
        cb(event, payload);
      } catch {
        // Ignore listener errors
      }
    });
  };
  return {
    getView: async () => ({
      success: true,
      mode: activeMode,
      loop: { enabled: loopEnabled, start: loopStart, end: loopEnd },
      sceneGains: { ...sceneGains },
      sceneGainsBypassed,
      view: {
        mode: activeMode,
        sections: [],
        loop: { enabled: loopEnabled, start: loopStart, end: loopEnd },
        sceneGains: { ...sceneGains },
        sceneGainsBypassed,
      },
    }),
    getPosition: async () => {
      const st = transport?.getTransportState?.() ?? { playing: false, bpm: 120, positionBeats: 0 };
      const seconds = (st.positionBeats * 60) / Math.max(1, st.bpm);
      return { success: true, seconds, beats: st.positionBeats, playing: st.playing };
    },
    applyOps: unsupportedOnWeb('Arrangement edits'),
    undo: unsupportedOnWeb('Arrangement undo'),
    undoRemote: unsupportedOnWeb('Arrangement undo'),
    redo: unsupportedOnWeb('Arrangement redo'),
    enterMode: async () => {
      activeMode = 'arrangement';
      emit('mode', { mode: activeMode });
      return { success: true, mode: activeMode };
    },
    leaveMode: async () => {
      activeMode = 'session';
      emit('mode', { mode: activeMode });
      return { success: true, mode: activeMode };
    },
    play: async () => {
      await transport?.play?.();
      emit('play', { playing: true });
      return { success: true };
    },
    stop: async () => {
      await transport?.stop?.();
      emit('stop', { playing: false });
      return { success: true };
    },
    seek: async (beats = 0) => {
      const next = Number.isFinite(beats) ? Math.max(0, beats) : 0;
      await transport?.seek?.(next);
      emit('seek', { beats: next });
      return { success: true, beats: next };
    },
    setLoop: async (enabled = false) => {
      loopEnabled = Boolean(enabled);
      emit('loop', { enabled: loopEnabled, start: loopStart, end: loopEnd });
      return { success: true, enabled: loopEnabled };
    },
    setLoopRange: async (start = 0, end = 4) => {
      loopStart = Number.isFinite(start) ? Math.max(0, start) : 0;
      loopEnd = Number.isFinite(end) ? Math.max(loopStart, end) : loopStart + 4;
      emit('loop', { enabled: loopEnabled, start: loopStart, end: loopEnd });
      return { success: true, start: loopStart, end: loopEnd };
    },
    setLevelStreaming: async (enabled = false) => {
      levelStreaming = Boolean(enabled);
      return { success: true, enabled: levelStreaming };
    },
    acknowledgeNewLayer: async () => ({ success: true }),
    renderStale: async () => ({ success: true, stale: false }),
    normalizeKickLevels: unsupportedOnWeb('Kick level normalizing'),
    assignTakes: unsupportedOnWeb('Assigning takes'),
    setSceneGain: async (sceneId = 'scene-1', gainDb = 0) => {
      if (sceneId && Number.isFinite(gainDb)) {
        sceneGains[sceneId] = gainDb;
        emit('sceneGain', { sceneId, gainDb });
      }
      return { success: true, sceneId, gainDb: sceneGains[sceneId] ?? 0 };
    },
    setSceneGainsBypassed: async (bypassed = false) => {
      sceneGainsBypassed = Boolean(bypassed);
      emit('sceneGainsBypassed', { bypassed: sceneGainsBypassed });
      return { success: true, bypassed: sceneGainsBypassed };
    },
    getPeaks: async () => ({ success: true, peaks: [] }),
    clipboardGet: async () => ({ success: true, clipboard }),
    clipboardSet: async (next: unknown) => {
      clipboard = next ?? null;
      return { success: true };
    },
    exportContext: async () => ({
      ok: false,
      success: false,
      unsupported: true,
      tracks: [],
      scenes: [],
    }),
    export: async () => ({
      ok: false,
      success: false,
      unsupported: true,
      error: { code: 'UNSUPPORTED', message: 'Arrangement export is available in the desktop app.' },
    }),
    exportCancel: async () => ({ success: true }),
    chooseExportFolder: async () => ({ canceled: true, folderPath: null }),
    on: (cb?: (event: string, payload?: unknown) => void): FallbackUnsub => {
      if (typeof cb !== 'function') return noopUnsub;
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };
}

export function createBrowserShimFallbacks(deps: BrowserFallbackDeps) {
  let autoHeal = false;
  let diagMode: 'off' | 'normal' | 'verbose' = 'normal';
  const analyticsBuffer: Array<{ event: string; payload?: unknown; ts: string }> = [];
  const recordAnalytics = (event: string, payload?: unknown) => {
    analyticsBuffer.push({ event, payload, ts: new Date().toISOString() });
    if (analyticsBuffer.length > 200) analyticsBuffer.shift();
    return { success: true };
  };

  return {
    namespaces: {
      arrangement: createArrangementFallback({
        getTransportState: deps.getTransportState,
      }),
      synthTrack: {
        loadToEngine: async () => ({ success: true, tracksLoaded: 0, totalTracks: 0 }),
        invalidateEngineMap: async () => ({ success: true }),
        syncBulkTracks: async () => ({ success: true }),
      },
      undo: {
        undo: async () => ({ ok: false, ...unsupportedOnWebResult('Undo') }),
        redo: async () => ({ ok: false, ...unsupportedOnWebResult('Redo') }),
        canUndo: async () => false,
        canRedo: async () => false,
      },
      document: {
        getDirtyState: async () => ({
          projectId: deps.getActiveProjectId(),
          dirty: false,
        }),
        onDirtyChanged: (): FallbackUnsub => noopUnsub,
      },
      reconcile: {
        scan: async () => ({ success: true, ghostTracks: [], missingTracks: [] }),
        surface: unsupportedOnWeb('Surfacing reconcile results'),
        getAutoHeal: async () => autoHeal,
        setAutoHeal: async (enabled: boolean) => {
          autoHeal = Boolean(enabled);
          return { success: true, enabled: autoHeal };
        },
        onAutoHealed: (): FallbackUnsub => noopUnsub,
      },
      uiCommands: {
        postCatalogue: async () => ({ success: true }),
        onRequest: (): FallbackUnsub => noopUnsub,
        reply: async () => ({ success: true }),
      },
      editMenu: {
        onCommand: (): FallbackUnsub => noopUnsub,
        native: async () => false,
      },
      diagnostics: {
        getState: async () => ({ mode: diagMode, verboseUntil: null }),
        setMode: async (mode: 'off' | 'normal' | 'verbose') => {
          diagMode = mode;
          return { success: true, mode: diagMode };
        },
        saveBundle: async () => ({
          success: false,
          unsupported: true,
          error: 'Diagnostic bundle export is available in the desktop app.',
        }),
      },
      system: {
        getHomeDir: async () => '',
        getTransportState: async () => {
          const st = deps.getTransportState();
          const playing = Boolean(st.playing);
          const bpm = Number.isFinite(st.bpm) && st.bpm > 0 ? st.bpm : 120;
          const beatsPerBar =
            Number.isFinite(st.beatsPerBar) && (st.beatsPerBar ?? 0) > 0
              ? (st.beatsPerBar as number)
              : 4;
          const positionBeats =
            Number.isFinite(st.positionBeats) && st.positionBeats >= 0 ? st.positionBeats : 0;
          const position = (positionBeats * 60) / bpm;
          const measures = Math.max(1, Math.ceil(positionBeats / beatsPerBar));
          return {
            success: true,
            isPlaying: playing,
            isPaused: !playing && positionBeats > 0,
            isRecording: false,
            position,
            measures,
            currentMeasure: measures,
            timestamp: Date.now(),
            playing,
            bpm,
            positionBeats,
            beatsPerBar,
          };
        },
      },
      dialog: {
        showMessageBox: async () => ({ success: true, response: 0 }),
      },
      analytics: {
        wizardStarted: async (payload?: unknown) => recordAnalytics('wizardStarted', payload),
        wizardCompleted: async (payload?: unknown) => recordAnalytics('wizardCompleted', payload),
        wizardStep: async (payload?: unknown) => recordAnalytics('wizardStep', payload),
        signupGateShown: async (payload?: unknown) => recordAnalytics('signupGateShown', payload),
        signupBrowserAbandoned: async (payload?: unknown) => recordAnalytics('signupBrowserAbandoned', payload),
      },
    },
    authExtensions: {
      getToken: async () => deps.getAuthToken(),
      onLateCallback: (): FallbackUnsub => noopUnsub,
    },
    engineExtensions: {
      onProjectReset: (): FallbackUnsub => noopUnsub,
      onSceneActivated: (): FallbackUnsub => noopUnsub,
    },
    projectBindingExtensions: {
      onFreezeAutoUnfrozen: (): FallbackUnsub => noopUnsub,
      onFreezePlaybackStopped: (): FallbackUnsub => noopUnsub,
      onFreezeTrackChanged: (): FallbackUnsub => noopUnsub,
    },
    setupExtensions: {
      platform: 'web' as const,
      rescanSurgeXt: async () => ({ ...unsupportedOnWebResult('Looking for Surge XT'), installed: false, loadable: false }),
      openSoundSettings: async () => ({
        opened: false,
        error: 'System sound settings are managed by your browser.',
      }),
      mcpDiscoveryFileHint: 'browser://mcp-session',
    },
  };
}
