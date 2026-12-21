// Modular browser-mode fallback namespaces & event hooks for window.electronAPI.
// Extracted from browserElectronApiShim.ts to avoid clashing with parallel feature
// modules (e.g. browserPluginState.ts, browserProjectPersistence.ts).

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

export function createArrangementFallback() {
  let clipboard: unknown = null;
  return {
    getView: async () => ({ success: false, unsupported: true, view: null }),
    getPosition: async () => ({ success: true, seconds: 0, beats: 0, playing: false }),
    applyOps: async () => ({ success: false, unsupported: true }),
    undo: async () => ({ success: false, unsupported: true }),
    undoRemote: async () => ({ success: false, unsupported: true }),
    redo: async () => ({ success: false, unsupported: true }),
    enterMode: async () => ({ success: true, mode: 'browser' }),
    leaveMode: async () => ({ success: true }),
    play: async () => ({ success: true }),
    stop: async () => ({ success: true }),
    seek: async () => ({ success: true }),
    setLoop: async () => ({ success: true }),
    setLoopRange: async () => ({ success: true }),
    setLevelStreaming: async () => ({ success: true }),
    acknowledgeNewLayer: async () => ({ success: true }),
    renderStale: async () => ({ success: true, stale: false }),
    normalizeKickLevels: async () => ({ success: false, unsupported: true }),
    assignTakes: async () => ({ success: false, unsupported: true }),
    setSceneGain: async () => ({ success: true }),
    setSceneGainsBypassed: async () => ({ success: true }),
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
    on: (): FallbackUnsub => noopUnsub,
  };
}

export function createBrowserShimFallbacks(deps: BrowserFallbackDeps) {
  let autoHeal = false;
  let diagMode: 'off' | 'normal' | 'verbose' = 'normal';

  return {
    namespaces: {
      arrangement: createArrangementFallback(),
      synthTrack: {
        loadToEngine: async () => ({ success: true, tracksLoaded: 0, totalTracks: 0 }),
        invalidateEngineMap: async () => ({ success: true }),
        syncBulkTracks: async () => ({ success: true }),
      },
      undo: {
        undo: async () => ({ ok: false, success: false, unsupported: true }),
        redo: async () => ({ ok: false, success: false, unsupported: true }),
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
        surface: async () => ({ success: false, unsupported: true }),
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
          return {
            playing: st.playing,
            bpm: st.bpm,
            positionBeats: st.positionBeats,
            beatsPerBar: st.beatsPerBar ?? 4,
          };
        },
      },
      analytics: {
        wizardStarted: async () => ({ success: true }),
        wizardCompleted: async () => ({ success: true }),
        wizardStep: async () => ({ success: true }),
        signupGateShown: async () => ({ success: true }),
        signupBrowserAbandoned: async () => ({ success: true }),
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
      rescanSurgeXt: async () => ({ installed: true, loadable: true }),
      openSoundSettings: async () => ({
        opened: false,
        error: 'System sound settings are managed by your browser.',
      }),
      mcpDiscoveryFileHint: 'browser://mcp-session',
    },
  };
}
