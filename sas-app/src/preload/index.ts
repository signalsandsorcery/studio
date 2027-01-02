import { contextBridge, ipcRenderer, webUtils } from 'electron';

/** shared/paths DISCOVERY_DIR_ARG (the sandboxed preload imports no module of the app; a test pins the two equal). */
export const PRELOAD_DISCOVERY_DIR_ARG = '--sas-discovery-dir=';

/** Linux: the real mcp.json path from the folder main passed (getRuntimeDir), else the rule as text. */
export function mcpDiscoveryHintFromArgv(argv: readonly string[]): string {
  const dir = argv.find(a => a.startsWith(PRELOAD_DISCOVERY_DIR_ARG))?.slice(PRELOAD_DISCOVERY_DIR_ARG.length);
  return dir ? `${dir}/mcp.json` : '$XDG_RUNTIME_DIR/signals-and-sorcery/mcp.json';
}
import type { MusicEngineAPI } from '../main/music-engine-api';
import type {
  AppPathGroup,
  ClearExportsResult,
  RevealPathResult,
} from '../shared/types/app-paths.types';
import type { StemModelInstallResult, StemModelStatus } from '../shared/types/stem-model-setup.types';
import type { TrackSyncReport } from '../main/services/track-reconciliation-service';
import type {
  AnchorMixApplyResponse,
  AnchorMixPlanResponse,
} from '../shared/types/anchor-mix.types';
import type { MasterMonitorFxEntry } from '../shared/types/master-monitor.types';
import type { IntentTrigger } from '../shared/ui-commands/protocol';
import type { FreezeOperationSnapshot } from '../shared/types/freeze-operation.types';
import type { ConvertCopyUiAnswer } from '../shared/convert/copy-report';
import type { SongVisualsAddressCheck, SongVisualsChange, SongVisualsProgress, SongVisualsReply } from '../shared/sasplay/song-visuals-view';
import type { KickLevelsOutcome, KickLevelsRequest } from '../shared/types/kick-levels.types';
import type { AssignTakesOutcome, AssignTakesRequest } from '../shared/types/assign-takes.types';
import type { ArrangementClipboard, Op, SceneGain } from '@signalsandsorcery/arranger-contract';
import type {
  ArrangementDocChangedEvent,
  ArrangementEditResult,
  ArrangementEngineStateEvent,
  ArrangementExportContext,
  ArrangementIpcReply,
  ArrangementPeaksReply,
  ArrangementPeaksRequest,
  ArrangementLevelsEvent,
  ArrangementModeChangedEvent,
  ArrangementPlaybackEventPayload,
  ArrangementPrepProgressEvent,
  ArrangementStemsStatusEvent,
  ArrangementViewState,
  ArrangementPlayheadSample,
  ArrangementClipboardChangedEvent,
} from '../shared/types/arrangement-editor.types';
import type { SceneTransitions } from '../shared/types/song-transitions.types';
import type { CompiledLabGlyph } from '../shared/glyphs/glyph-compiler';
import type { SongPublishBridge, SongPublishing } from '../shared/types/song-publish.types';
import type { InstrumentDescriptor } from '../shared/types/plugin-sdk.types';
import type { UiCataloguePost, UiReply, UiRequest } from '../shared/ui-commands/protocol';

// ============================================================================
// CONSOLE LOG CAPTURE - Send renderer logs to main process for NDJSON storage
// ============================================================================
// This allows Claude Code to read web console logs without manual copy-paste
const levels: Array<keyof Console> = ['log', 'info', 'warn', 'error'];
levels.forEach(level => {
  const orig = console[level] as (...args: any[]) => void;
  (console as any)[level] = (...args: any[]) => {
    try {
      // Send to main process for NDJSON logging
      ipcRenderer.send('renderer-log', {
        level,
        ts: Date.now(),
        payload: args.map(a =>
          a instanceof Error
            ? { __err: true, message: a.message, stack: a.stack }
            : a
        ),
      });
    } catch {
      // Avoid breaking the page if logging fails
    }
    // Call original console method to keep DevTools logs intact
    orig.apply(console, args);
  };
});

// E2E Test Mode - Expose before any other APIs so it's available immediately
// This flag bypasses auth and setup wizard for Playwright tests
const isE2ETestMode = process.env.E2E_TEST_MODE === 'true';
console.log('[Preload] E2E_TEST_MODE env:', process.env.E2E_TEST_MODE, '-> isE2ETestMode:', isE2ETestMode);
if (isE2ETestMode) {
  console.log('[Preload] E2E test mode ENABLED - injecting window flag');
}
// Always expose the flag (as a getter function that returns the value)
// contextBridge can only expose functions/objects with methods, not raw primitives directly
/** S-222: the mutations:tool-executed subscribers, served by one ipcRenderer listener. */
const toolExecutedSubscribers = new Set<(data: { action: string; result: unknown; timestamp: number }) => void>();
let toolExecutedBridge: ((event: unknown, data: { action: string; result: unknown; timestamp: number }) => void) | null = null;
/**
 * #614: the domain:event subscribers, served by one ipcRenderer listener, as S-222 did for mutations:tool-executed.
 * Each subscription used to add its own ipcRenderer listener; the workstation alone holds 13+ at once (the panel-list
 * refresh's five types, the core document reload, the orchestrator, binding, routing, scene levels, ...), so every
 * project open tripped Node's MaxListenersExceededWarning without any listener leaking.
 */
type DomainEventMessage = { type: string; timestamp: number; payload: Record<string, unknown> };
interface DomainEventSubscriber {
  filterType: string | undefined;
  callback: (event: DomainEventMessage) => void;
}
const domainEventSubscribers = new Set<DomainEventSubscriber>();
let domainEventBridge: ((event: unknown, data: DomainEventMessage) => void) | null = null;

contextBridge.exposeInMainWorld('__E2E_TEST_MODE__', isE2ETestMode);
// S-866 A1+A2, D-878: the store-recording switch, for the Recorder panel. The sandboxed preload cannot import main's
// rule (src/main/services/store-recording-lab.ts storeRecordingLab), so it repeats it: on unless SAS_STORE_RECORDING=0,
// off on Windows unless SAS_STORE_RECORDING=1 (#556). Guard: store-recording-on.d878.test.ts reads these lines.
const storeRecordingEnv = process.env.SAS_STORE_RECORDING;
const storeRecordingOn = storeRecordingEnv === '1' || (storeRecordingEnv !== '0' && process.platform !== 'win32');
contextBridge.exposeInMainWorld('__SAS_STORE_RECORDING_LAB__', storeRecordingOn);
// D-872: why the Recorder is off, when it is (the renderer shows RECORDING_WINDOWS_MESSAGE on Windows).
contextBridge.exposeInMainWorld('__SAS_RECORDING_OFF_REASON__', storeRecordingOn ? null : process.platform === 'win32' && storeRecordingEnv !== '0' ? 'windows' : 'opted-out');

// Expose protected methods that allow the renderer process to use
// the ipcRenderer without exposing the entire object
/** Main → renderer channels the arrangement editor may subscribe to. */
const ARRANGEMENT_PUSH_CHANNELS: ReadonlySet<string> = new Set([
  'arrangement:doc-changed',
  'arrangement:mode-changed',
  'arrangement:playback-event',
  'arrangement:stems-status',
  'arrangement:prep-progress',
  'arrangement:clipboard-changed',
  'engine:arrangementLevels',
  'engine:arrangementStateChanged',
  'engine:arrangementEnded',
  'engine:arrangementBuildProgress',
  'engine:playbackOwnerChanged',
]);

/** Calls back for what main sends on a channel, until the returned function is called. */
const heard = <T>(channel: string, callback: (payload: T) => void): (() => void) => {
  const handler = (_: unknown, payload: T): void => callback(payload);
  ipcRenderer.on(channel, handler);
  return () => { ipcRenderer.removeListener(channel, handler); };
};
const sceneTransitions: SceneTransitions = {
  list: () => ipcRenderer.invoke('arrangement:transitions:list'),
  make: (wishes) => ipcRenderer.invoke('arrangement:transitions:make', wishes),
  stop: (pair) => ipcRenderer.invoke('arrangement:transitions:stop', pair),
  choose: (pair, options) => ipcRenderer.invoke('arrangement:transitions:choose', pair, options),
  remove: (option) => ipcRenderer.invoke('arrangement:transitions:remove', option),
  sound: (option) => ipcRenderer.invoke('arrangement:transitions:sound', option),
  onProgress: (callback) => heard('arrangement:transitions-progress', callback),
  onChanged: (callback) => heard<null>('arrangement:transitions-changed', () => callback()),
};
const songPublish: SongPublishBridge = {
  context: () => ipcRenderer.invoke('arrangement:publish:context'),
  start: (request) => ipcRenderer.invoke('arrangement:publish:start', request),
  stop: () => ipcRenderer.invoke('arrangement:publish:stop'),
  state: (id) => ipcRenderer.invoke('arrangement:publish:state', id),
  takeDown: (id) => ipcRenderer.invoke('arrangement:publish:takeDown', id),
  updateGlyphs: (id, reset) => ipcRenderer.invoke('arrangement:publish:updateGlyphs', id, reset),
  onProgress: (callback) => heard('arrangement:publish-progress', callback),
};

/**
 * The undo step a page action names for its saves (shared/utils/page-undo-step.ts, #683 row 85): one more argument
 * when there is one, and the call exactly as before when there is none.
 */
function stepArg(undoStep?: string): [] | [string] {
  return undoStep === undefined ? [] : [undoStep];
}

function saveArgs(id: string, revision?: string): [string] | [string, string] {
  return revision === undefined ? [id] : [id, revision];
}

/** What a change needs from the page to the project: a few calls, one after the other. */
const ON_ITS_WAY_MS = 250;

/**
 * Quit asks the page to store what it shows: a field that is still being typed in is left, and changes that wait a
 * moment before they are stored (the panels' `storeSoon`) go now. The answer is sent when they are on their way.
 */
ipcRenderer.on('app:store-now', () => {
  const field = document.activeElement;
  const typed = field instanceof HTMLElement && field.matches('input, textarea, [contenteditable="true"]');
  if (typed) field.blur();
  const waited = !window.dispatchEvent(new Event('sas:store-now', { cancelable: true })); // cancelled: something waited
  setTimeout(() => ipcRenderer.send('app:stored'), typed || waited ? ON_ITS_WAY_MS : 0);
});

contextBridge.exposeInMainWorld('electronAPI', {
  // Store operations
  store: {
    get: (key: string) => ipcRenderer.invoke('store:get', key),
    set: (key: string, value: any) => ipcRenderer.invoke('store:set', key, value),
    delete: (key: string) => ipcRenderer.invoke('store:delete', key),
    clear: () => ipcRenderer.invoke('store:clear')
  },

  // Tool operations (new — routes through in-process ToolRegistry)
  tools: {
    execute: (method: string, params?: any, requestId?: string) => ipcRenderer.invoke('tools:execute', method, params, requestId),
    list: () => ipcRenderer.invoke('tools:list'),
  },

  // Local arrangement editor (S-061): actions + push events (ipc-handlers/arrangement.ts)
  arrangement: {
    // S-372: the project the window shows (main refuses a view of another one: PROJECT_MISMATCH).
    getView: (expectedProjectId?: string) => ipcRenderer.invoke('arrangement:getView', expectedProjectId ?? null),
    getPosition: () => ipcRenderer.invoke('arrangement:getPosition'),
    applyOps: (arrangementId: string, ops: unknown[], label: string) => ipcRenderer.invoke('arrangement:applyOps', arrangementId, ops, label),
    undo: (arrangementId: string) => ipcRenderer.invoke('arrangement:undo', arrangementId),
    undoRemote: (arrangementId: string, seq?: number) => ipcRenderer.invoke('arrangement:undoRemote', arrangementId, seq ?? null),
    redo: (arrangementId: string) => ipcRenderer.invoke('arrangement:redo', arrangementId),
    enterMode: (expectedProjectId?: string) => ipcRenderer.invoke('arrangement:enterMode', expectedProjectId ?? null),
    leaveMode: () => ipcRenderer.invoke('arrangement:leaveMode'),
    play: (fromSeconds?: number) => ipcRenderer.invoke('arrangement:play', fromSeconds),
    stop: (returnToStart?: boolean) => ipcRenderer.invoke('arrangement:stop', returnToStart === true),
    seek: (seconds: number) => ipcRenderer.invoke('arrangement:seek', seconds),
    setLoop: (instanceId: string | null) => ipcRenderer.invoke('arrangement:setLoop', instanceId),
    setLoopRange: (loop: { startBeat: number; endBeat: number; enabled: boolean }) => ipcRenderer.invoke('arrangement:setLoopRange', loop),
    setLevelStreaming: (enabled: boolean) => ipcRenderer.invoke('arrangement:setLevelStreaming', enabled),
    acknowledgeNewLayer: (trackId: string) => ipcRenderer.invoke('arrangement:acknowledgeNewLayer', trackId),
    renderStale: () => ipcRenderer.invoke('arrangement:renderStale'),
    // S-270 / S-321: Match scene levels — overall loudness or the kick (measure → solve → each scene's level, not undoable), a hand-set scene level, "Hear without".
    normalizeKickLevels: (req: KickLevelsRequest) => ipcRenderer.invoke('arrangement:normalizeKickLevels', req),
    // S-318 (lyrics per verse): the k-th instance of a scene plays take k; apply:false plans only.
    assignTakes: (req: AssignTakesRequest) => ipcRenderer.invoke('arrangement:assignTakes', req),
    setSceneGain: (sceneId: string, gainDb: number | null) => ipcRenderer.invoke('arrangement:setSceneGain', sceneId, gainDb),
    setSceneGainsBypassed: (bypassed: boolean) => ipcRenderer.invoke('arrangement:setSceneGainsBypassed', bypassed),
    getPeaks: (req?: ArrangementPeaksRequest) => ipcRenderer.invoke('arrangement:getPeaks', req ?? {}),
    clipboardGet: () => ipcRenderer.invoke('arrangement:clipboardGet'),
    clipboardSet: (clipboard: ArrangementClipboard | null) => ipcRenderer.invoke('arrangement:clipboardSet', clipboard),
    exportContext: () => ipcRenderer.invoke('arrangement:exportContext'),
    // S-133: the Export dialog's Export / Cancel (the arrangement_export tool's handler, no second approval).
    export: (params: Record<string, unknown>) => ipcRenderer.invoke('arrangement:export', params),
    exportCancel: (jobId?: string) => ipcRenderer.invoke('arrangement:exportCancel', jobId ?? null),
    chooseExportFolder: (current?: string) => ipcRenderer.invoke('arrangement:chooseExportFolder', current ?? null),
    transitions: sceneTransitions,
    publish: songPublish,
    on: (channel: string, callback: (payload: unknown) => void) => {
      if (!ARRANGEMENT_PUSH_CHANNELS.has(channel)) throw new Error(`not an arrangement channel: ${channel}`);
      const handler = (_: unknown, payload: unknown) => callback(payload);
      ipcRenderer.on(channel, handler);
      return () => ipcRenderer.removeListener(channel, handler);
    },
  },

  // MCP operations (legacy — routes through ToolRegistry, will be removed)
  mcp: {
    setProvider: (provider: string) => ipcRenderer.invoke('mcp:set-provider', provider),
    updateApiKey: (apiKey: string | undefined) => ipcRenderer.invoke('mcp:update-api-key', apiKey),
    execute: (method: string, params?: any, requestId?: string) => ipcRenderer.invoke('mcp:execute', method, params, requestId),
    getTools: () => ipcRenderer.invoke('mcp:getTools'),
    getToolMismatches: () => ipcRenderer.invoke('mcp:getToolMismatches'),
    getToolValidationReport: () => ipcRenderer.invoke('mcp:getToolValidationReport'),
    exportToolMappings: () => ipcRenderer.invoke('mcp:exportToolMappings'),
    onStatusChange: (callback: (status: any) => void) => {
      ipcRenderer.on('mcp:status-change', (_, status) => callback(status));
    },
    onError: (callback: (error: any) => void) => {
      ipcRenderer.on('mcp:error', (_, error) => callback(error));
    }
  },

  // Auth operations
  auth: {
    clerkLogin: () => ipcRenderer.invoke('auth:clerk-login'),
    clerkCancelLogin: () => ipcRenderer.invoke('auth:cancel-login'),
    copyPendingAuthUrl: () => ipcRenderer.invoke('auth:copy-pending-auth-url'),
    clerkLogout: () => ipcRenderer.invoke('auth:clerk-logout'),
    getToken: () => ipcRenderer.invoke('auth:get-token'),
    hasToken: () => ipcRenderer.invoke('auth:has-token'),
    isTokenExpired: () => ipcRenderer.invoke('auth:is-token-expired'),
    // S-610: a browser came back for an expired / replaced / cancelled / unknown sign-in.
    onLateCallback: (callback: (info: { reason: string }) => void) => {
      const handler = (_: unknown, info: { reason: string }) => callback(info);
      ipcRenderer.on('auth-late-callback', handler);
      return () => ipcRenderer.removeListener('auth-late-callback', handler);
    }
  },

  // Gateway API operations - centralized gateway client
  gateway: {
    geminiChatCompletion: (request: any) => ipcRenderer.invoke('gateway:gemini-chat-completion', request),
    getUser: () => ipcRenderer.invoke('gateway:get-user'),
    getUsage: () => ipcRenderer.invoke('gateway:get-usage'),
    onTokenLimitExceeded: (callback: (usageInfo: any) => void) => {
      const handler = (_: any, usageInfo: any) => callback(usageInfo);
      ipcRenderer.on('token-limit-exceeded', handler);
      return () => ipcRenderer.removeListener('token-limit-exceeded', handler);
    },
    onAuthExpired: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on('auth-expired', handler);
      return () => ipcRenderer.removeListener('auth-expired', handler);
    }
  },

  // Window controls
  window: {
    minimize: () => ipcRenderer.invoke('window:minimize'),
    maximize: () => ipcRenderer.invoke('window:maximize'),
    close: () => ipcRenderer.invoke('window:close')
  },

  // The Edit menu (S-099): commands the menu sends, and the standard editing fallback.
  editMenu: {
    onCommand: (callback: (command: string) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, command: string): void => callback(command);
      ipcRenderer.on('app:edit-command', listener);
      return (): void => {
        ipcRenderer.removeListener('app:edit-command', listener);
      };
    },
    native: (command: string): Promise<boolean> => ipcRenderer.invoke('app:edit-native', command),
  },

  // The File menu's export of the song for the player.
  fileMenu: {
    onExportSong: (callback: () => void): (() => void) => {
      const listener = (): void => callback();
      ipcRenderer.on('app:export-song', listener);
      return (): void => {
        ipcRenderer.removeListener('app:export-song', listener);
      };
    },
  },

  // S-390: the visible command layer — the renderer's catalogue and its answers to main's CommandGateway.
  uiCommands: {
    postCatalogue: (post: UiCataloguePost): Promise<unknown> => ipcRenderer.invoke('ui:catalogue', post),
    onRequest: (callback: (request: UiRequest) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, request: UiRequest): void => callback(request);
      ipcRenderer.on('ui:command', listener);
      return (): void => {
        ipcRenderer.removeListener('ui:command', listener);
      };
    },
    reply: (reply: UiReply): Promise<unknown> => ipcRenderer.invoke('ui:commandResult', reply),
  },

  // System helpers
  system: {
    getHomeDir: () => ipcRenderer.invoke('system:getHomeDir'),
    getTransportState: () => ipcRenderer.invoke('system:getTransportState')
  },

  // Audio helpers
  audio: {
    testTone: (options?: { frequency?: number; level?: number }) => ipcRenderer.invoke('audio:testTone', options),
    exportScene: (params: { sceneId: string; defaultFilename?: string }) =>
      ipcRenderer.invoke('audio:exportScene', params) as Promise<{
        success: boolean;
        filePath?: string;
        canceled?: boolean;
        warning?: string;
        error?: string;
      }>
  },

  // Audio Engine status
  audioEngine: {
    getStatus: () => ipcRenderer.invoke('audioEngine:getStatus') as Promise<{
      status: 'checking' | 'running' | 'stopped' | 'error' | 'starting';
      pid?: number;
      port?: number;
      version?: string;
      error?: string;
    }>
  },

  // Engine events (pushed from C++ via IPC)
  // These enable event-driven UI updates instead of polling
  engine: {
    // Transport state changes (play/stop/position/BPM)
    onTransportStateChanged: (callback: (data: { property: string; value: unknown; position?: number }) => void) => {
      const handler = (_: unknown, data: { property: string; value: unknown; position?: number }) => callback(data);
      ipcRenderer.on('engine:transportStateChanged', handler);
      return () => ipcRenderer.removeListener('engine:transportStateChanged', handler);
    },
    // Track state changes (mute/solo/volume/pan)
    onTrackStateChanged: (callback: (data: { trackId: string; property: string; value: unknown }) => void) => {
      const handler = (_: unknown, data: { trackId: string; property: string; value: unknown }) => callback(data);
      ipcRenderer.on('engine:trackStateChanged', handler);
      return () => ipcRenderer.removeListener('engine:trackStateChanged', handler);
    },
    // Deck state changes (play/stop/mute)
    onDeckStateChanged: (callback: (data: { deckId: string; property: string; value: unknown }) => void) => {
      const handler = (_: unknown, data: { deckId: string; property: string; value: unknown }) => callback(data);
      ipcRenderer.on('engine:deckStateChanged', handler);
      return () => ipcRenderer.removeListener('engine:deckStateChanged', handler);
    },
    // Performance deck (loop-b) state changes — Phase 3 #1 push channel.
    // Fires on every play / stop / queueLoop / clearQueue / outputChannels
    // change.
    onPerformanceDeckStateChanged: (
      callback: (data: { property: string; value?: unknown; sceneId?: string; filePath?: string; deck?: unknown }) => void,
    ) => {
      const handler = (_: unknown, data: { property: string; value?: unknown; sceneId?: string; filePath?: string; deck?: unknown }) => callback(data);
      ipcRenderer.on('engine:performanceDeckStateChanged', handler);
      return () => ipcRenderer.removeListener('engine:performanceDeckStateChanged', handler);
    },
    // Playback stalled (watchdog detected audio not flowing)
    onPlaybackStalled: (callback: (data: { deckId: string; reason: string }) => void) => {
      const handler = (_: unknown, data: { deckId: string; reason: string }) => callback(data);
      ipcRenderer.on('engine:playbackStalled', handler);
      return () => ipcRenderer.removeListener('engine:playbackStalled', handler);
    },
    // A mutation was rejected fast because a plugin editor has the message
    // thread wedged (e.g. loading a preset). Used to show a "plugin loading" toast.
    onPluginBusy: (callback: (data: { method?: string; messageThreadStallMs?: number | null }) => void) => {
      const handler = (_: unknown, data: { method?: string; messageThreadStallMs?: number | null }) => callback(data);
      ipcRenderer.on('engine:pluginBusy', handler);
      return () => ipcRenderer.removeListener('engine:pluginBusy', handler);
    },
    // Deck loop boundary crossed
    onDeckBoundary: (callback: (data: { deckId: string; loopCount: number; boundaryTime: number; nextBoundaryTime: number; loopBars: number; bpm: number; boundaryAudioSamplePosition?: number; boundaryHostTimeNs?: number }) => void) => {
      const handler = (_: unknown, data: { deckId: string; loopCount: number; boundaryTime: number; nextBoundaryTime: number; loopBars: number; bpm: number; boundaryAudioSamplePosition?: number; boundaryHostTimeNs?: number }) => callback(data);
      ipcRenderer.on('engine:deckBoundary', handler);
      return () => ipcRenderer.removeListener('engine:deckBoundary', handler);
    },
    // All decks stopped
    onAllDecksStopped: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on('engine:allDecksStopped', handler);
      return () => ipcRenderer.removeListener('engine:allDecksStopped', handler);
    },
    // Scene activated
    onSceneActivated: (callback: (data: { sceneId: string }) => void) => {
      const handler = (_: unknown, data: { sceneId: string }) => callback(data);
      ipcRenderer.on('engine:sceneActivated', handler);
      return () => ipcRenderer.removeListener('engine:sceneActivated', handler);
    },
    // Project loaded
    onProjectLoaded: (callback: (data: { filePath: string; project: unknown; tracks: unknown[]; decks: unknown }) => void) => {
      const handler = (_: unknown, data: { filePath: string; project: unknown; tracks: unknown[]; decks: unknown }) => callback(data);
      ipcRenderer.on('engine:projectLoaded', handler);
      return () => ipcRenderer.removeListener('engine:projectLoaded', handler);
    },
    // Project reset (new project created — renderer should re-trigger loadToEngine)
    onProjectReset: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on('project:reset', handler);
      return () => ipcRenderer.removeListener('project:reset', handler);
    },
    // Track assigned to deck
    onTrackAssignedToDeck: (callback: (data: { trackId: string; deckId: string }) => void) => {
      const handler = (_: unknown, data: { trackId: string; deckId: string }) => callback(data);
      ipcRenderer.on('engine:trackAssignedToDeck', handler);
      return () => ipcRenderer.removeListener('engine:trackAssignedToDeck', handler);
    },
    // Graph ready (audio engine prepared for instant playback)
    onGraphReady: (callback: (data: { graphReady: boolean }) => void) => {
      const handler = (_: unknown, data: { graphReady: boolean }) => callback(data);
      ipcRenderer.on('engine:graphReady', handler);
      return () => ipcRenderer.removeListener('engine:graphReady', handler);
    },
    // Audio device list changed (devices added/removed/changed)
    onSystemDefaultDeviceChanged: (callback: (data: { deviceName: string; isCurrent: boolean }) => void) => {
      const handler = (_: unknown, data: { deviceName: string; isCurrent: boolean }): void => callback(data);
      ipcRenderer.on('engine:systemDefaultDeviceChanged', handler);
      return () => ipcRenderer.removeListener('engine:systemDefaultDeviceChanged', handler);
    },
    onAudioDevicesChanged: (callback: (data: { devices: Array<{ id: string; name: string; isDefault: boolean; isEnabled: boolean }> }) => void) => {
      const handler = (_: unknown, data: { devices: Array<{ id: string; name: string; isDefault: boolean; isEnabled: boolean }> }) => callback(data);
      ipcRenderer.on('engine:audioDevicesChanged', handler);
      return () => ipcRenderer.removeListener('engine:audioDevicesChanged', handler);
    },
    // Get engine health metrics for diagnostics
    getHealthMetrics: () => ipcRenderer.invoke('engine:getHealthMetrics'),
    // S-481: the running engine's capability flags ({kind, source, flags})
    getCapabilities: () => ipcRenderer.invoke('engine:capabilities'),
    // Remove all listeners (cleanup)
    removeAllListeners: () => {
      ipcRenderer.removeAllListeners('engine:transportStateChanged');
      ipcRenderer.removeAllListeners('engine:trackStateChanged');
      ipcRenderer.removeAllListeners('engine:deckStateChanged');
      ipcRenderer.removeAllListeners('engine:performanceDeckStateChanged');
      ipcRenderer.removeAllListeners('engine:playbackStalled');
      ipcRenderer.removeAllListeners('engine:deckBoundary');
      ipcRenderer.removeAllListeners('engine:allDecksStopped');
      ipcRenderer.removeAllListeners('engine:sceneActivated');
      ipcRenderer.removeAllListeners('engine:projectLoaded');
      ipcRenderer.removeAllListeners('engine:trackAssignedToDeck');
      ipcRenderer.removeAllListeners('engine:graphReady');
      ipcRenderer.removeAllListeners('engine:audioDevicesChanged');
      ipcRenderer.removeAllListeners('engine:systemDefaultDeviceChanged');
    }
  },

  // Dialog API
  dialog: {
    showMessageBox: (options: {
      type?: 'none' | 'info' | 'error' | 'question' | 'warning';
      title?: string;
      message: string;
      detail?: string;
      buttons?: string[];
    }) => ipcRenderer.invoke('dialog:showMessageBox', options)
  },

  // Toast API
  toast: {
    show: (options: {
      type?: 'success' | 'error' | 'warning' | 'info';
      title: string;
      message?: string;
      duration?: number;
    }) => ipcRenderer.invoke('toast:show', options),
    onShow: (callback: (options: any) => void) => {
      const handler = (_: any, options: any) => callback(options);
      ipcRenderer.on('toast:show', handler);
      return () => ipcRenderer.removeListener('toast:show', handler);
    }
  },

  // S-555: the new engine's first plugin scan (one persistent toast, updated in place; Cancel = plugin.cancelScan)
  pluginScan: {
    onProgress: (callback: (view: { active: boolean; title: string; message: string; cancellable: boolean }) => void) => {
      const handler = (_: unknown, view: { active: boolean; title: string; message: string; cancellable: boolean }) => callback(view);
      ipcRenderer.on('pluginScan:progress', handler);
      return () => ipcRenderer.removeListener('pluginScan:progress', handler);
    },
    cancel: (): Promise<{ cancelled: boolean }> => ipcRenderer.invoke('pluginScan:cancel'),
  },

  // Version update notifications
  versionUpdate: {
    onUpdateAvailable: (callback: (payload: { currentVersion: string; latestVersion: string; downloadUrl: string; releaseNotesUrl?: string }) => void) => {
      const handler = (_: unknown, payload: { currentVersion: string; latestVersion: string; downloadUrl: string; releaseNotesUrl?: string }): void => callback(payload);
      ipcRenderer.on('version:update-available', handler);
      return () => ipcRenderer.removeListener('version:update-available', handler);
    },
    dismissVersion: (version: string) => ipcRenderer.invoke('version:dismiss-update', version)
  },

  // Shell operations (open external URLs, files, etc.)
  shell: {
    openExternal: (url: string) => ipcRenderer.invoke('open:external', url)
  },

  // Read-only "File Locations" surface for Settings.
  appPaths: {
    getPaths: () => ipcRenderer.invoke('app:getPaths'),
    reveal: (targetPath: string) => ipcRenderer.invoke('app:revealPath', targetPath),
    clearAbletonExports: () => ipcRenderer.invoke('ableton:clearExports'),
  },

  // User-facing undo/redo (Ctrl-Z + nav button): undo/redo return an
  // UndoResult (op + affected scene/track ids) so the renderer can drive
  // the right refresh.
  undo: {
    undo: () => ipcRenderer.invoke('undo:undo'),
    redo: () => ipcRenderer.invoke('undo:redo'),
    canUndo: () => ipcRenderer.invoke('undo:canUndo'),
    canRedo: () => ipcRenderer.invoke('undo:canRedo'),
    olderStepsGone: () => ipcRenderer.invoke('undo:olderStepsGone'),
  },

  // Connection management
  connection: {
    status: () => ipcRenderer.invoke('connection:status'),
    reconnect: (service: 'mcp' | 'api') => ipcRenderer.invoke('connection:reconnect', service),
    syncProject: () => ipcRenderer.invoke('connection:syncProject'),
    onStatusChange: (callback: (status: any) => void) => {
      const handler = (_: any, status: any) => callback(status);
      ipcRenderer.on('connection:status-change', handler);
      // Return cleanup function
      return () => ipcRenderer.removeListener('connection:status-change', handler);
    },
    onError: (callback: (error: any) => void) => {
      const handler = (_: any, error: any) => callback(error);
      ipcRenderer.on('connection:error', handler);
      // Return cleanup function
      return () => ipcRenderer.removeListener('connection:error', handler);
    },
    removeListeners: () => {
      ipcRenderer.removeAllListeners('connection:status-change');
      ipcRenderer.removeAllListeners('connection:error');
    }
  },

  // Scanner events
  scanner: {
    onScanComplete: (callback: (data: any) => void) => {
      const handler = (_: any, data: any) => callback(data);
      ipcRenderer.on('scanner:complete', handler);
      return () => ipcRenderer.removeListener('scanner:complete', handler);
    },
    onStructureViolation: (callback: (data: {
      issues: string[];
      topLevelTracks: string[];
      nestedFolders: string[];
      blocked: boolean;
      message: string;
    }) => void) => {
      const handler = (_: any, data: any) => callback(data);
      ipcRenderer.on('structure-violation', handler);
      return () => ipcRenderer.removeListener('structure-violation', handler);
    },
    onStructureValid: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on('structure-valid', handler);
      return () => ipcRenderer.removeListener('structure-valid', handler);
    },
    removeListeners: () => {
      ipcRenderer.removeAllListeners('scanner:complete');
      ipcRenderer.removeAllListeners('structure-violation');
      ipcRenderer.removeAllListeners('structure-valid');
    }
  },

  // CLI installer (macOS and Windows — Linux receives graceful fallbacks).
  //
  // - install: admin-prompted system-wide install at /usr/local/bin/sas; on Windows the user's PATH, no prompt
  // - installUserLocal: no-admin fallback at ~/.local/bin/sas
  //   (not on PATH by default — UI explains)
  // - uninstall: removes whichever installation is present
  cli: {
    getStatus: () => ipcRenderer.invoke('cli:getStatus'),
    install: () => ipcRenderer.invoke('cli:install'),
    installUserLocal: () => ipcRenderer.invoke('cli:installUserLocal'),
    uninstall: () => ipcRenderer.invoke('cli:uninstall'),
    uninstallUserLocal: () => ipcRenderer.invoke('cli:uninstallUserLocal'),
  },

  // Mutation events (AI agent → renderer reactivity)
  mutations: {
    // S-222 (D-094): ONE ipcRenderer listener fans out to every subscriber (each panel's host
    // subscribes — 11+ listeners tripped Node's MaxListeners warning on every page load).
    onToolExecuted: (callback: (data: { action: string; result: unknown; timestamp: number }) => void) => {
      toolExecutedSubscribers.add(callback);
      if (!toolExecutedBridge) {
        toolExecutedBridge = (_: unknown, data: { action: string; result: unknown; timestamp: number }): void => {
          for (const subscriber of [...toolExecutedSubscribers]) {
            try {
              subscriber(data);
            } catch (err) {
              console.error('[Preload] a mutations:tool-executed subscriber threw:', err);
            }
          }
        };
        ipcRenderer.on('mutations:tool-executed', toolExecutedBridge);
      }
      return () => {
        toolExecutedSubscribers.delete(callback);
        if (toolExecutedSubscribers.size === 0 && toolExecutedBridge) {
          ipcRenderer.removeListener('mutations:tool-executed', toolExecutedBridge);
          toolExecutedBridge = null;
        }
      };
    },
    removeListeners: () => {
      toolExecutedSubscribers.clear();
      if (toolExecutedBridge) ipcRenderer.removeListener('mutations:tool-executed', toolExecutedBridge);
      toolExecutedBridge = null;
    }
  },

  // Document dirty-state — drives the ● / "Edited" indicator and is read by the
  // Save-changes prompt at quit / project-switch.
  document: {
    getDirtyState: (): Promise<{ projectId: string | null; dirty: boolean }> =>
      ipcRenderer.invoke('document:get-dirty-state'),
    onDirtyChanged: (callback: (state: { projectId: string | null; dirty: boolean }) => void) => {
      const handler = (_: unknown, state: { projectId: string | null; dirty: boolean }) => callback(state);
      ipcRenderer.on('document:dirty-changed', handler);
      return () => ipcRenderer.removeListener('document:dirty-changed', handler);
    },
  },

  // Track reconciliation (engine↔DB ghost-track recovery + auto-heal toasts).
  reconcile: {
    scan: () => ipcRenderer.invoke('reconcile:scan'),
    surface: (engineId: string) => ipcRenderer.invoke('reconcile:surface', { engineId }),
    getAutoHeal: () => ipcRenderer.invoke('reconcile:get-auto-heal'),
    setAutoHeal: (enabled: boolean) => ipcRenderer.invoke('reconcile:set-auto-heal', enabled),
    onAutoHealed: (
      callback: (data: {
        count: number;
        tracks: Array<{ engineId: string; name: string; sceneName: string | null }>;
      }) => void,
    ) => {
      const handler = (
        _: unknown,
        data: { count: number; tracks: Array<{ engineId: string; name: string; sceneName: string | null }> },
      ) => callback(data);
      ipcRenderer.on('reconcile:auto-healed', handler);
      return () => ipcRenderer.removeListener('reconcile:auto-healed', handler);
    },
  },

  // Typed domain events (granular per-mutation reactivity).
  // See src/shared/types/domain-events.ts for the event catalogue.
  // UI should prefer these over `mutations.onToolExecuted` — patch local
  // state from the payload instead of triggering a full reload. The
  // legacy broadcast remains as a resync fallback.
  events: {
    /**
     * Subscribe to every domain event. Returns an unsubscribe function.
     * `type` can be a specific event type (e.g. 'track:created') to filter
     * client-side, or omitted to receive all events.
     */
    onDomainEvent: (
      typeOrCallback: string | ((event: { type: string; timestamp: number; payload: Record<string, unknown> }) => void),
      maybeCallback?: (event: { type: string; timestamp: number; payload: Record<string, unknown> }) => void
    ) => {
      const filterType = typeof typeOrCallback === 'string' ? typeOrCallback : undefined;
      const callback = typeof typeOrCallback === 'function' ? typeOrCallback : maybeCallback;
      if (!callback) {
        return () => {};
      }
      // #614: ONE ipcRenderer listener fans out to every subscriber (its own entry, so the same callback can
      // subscribe under two types), and goes away with the last of them.
      const subscriber: DomainEventSubscriber = { filterType, callback };
      domainEventSubscribers.add(subscriber);
      if (!domainEventBridge) {
        domainEventBridge = (_: unknown, event: DomainEventMessage): void => {
          for (const entry of [...domainEventSubscribers]) {
            if (entry.filterType && event.type !== entry.filterType) continue;
            try {
              entry.callback(event);
            } catch (err) {
              console.error('[Preload] a domain:event subscriber threw:', err);
            }
          }
        };
        ipcRenderer.on('domain:event', domainEventBridge);
      }
      return () => {
        domainEventSubscribers.delete(subscriber);
        if (domainEventSubscribers.size === 0 && domainEventBridge) {
          ipcRenderer.removeListener('domain:event', domainEventBridge);
          domainEventBridge = null;
        }
      };
    },
    removeListeners: () => {
      domainEventSubscribers.clear();
      if (domainEventBridge) ipcRenderer.removeListener('domain:event', domainEventBridge);
      domainEventBridge = null;
    }
  },

  // Project binding operations
  projectBinding: {
    getCurrentProject: () => ipcRenderer.invoke('project-binding:get-current-project'),
    getTracks: () => ipcRenderer.invoke('project-binding:get-tracks'),
    // Create track with preset state atomically (prevents partial saves)
    createTrackWithPreset: (
      trackInfo: {
        name: string;
        guid?: string;
        index?: number;
        role?: string;
        prompt?: string;
        sceneId?: string;
        parentFolderGuid?: string;
      },
      presetState?: {
        pluginState: string;
        synth?: { category: string; name: string };
        version: number;
        updated_at: number;
      }
    ) => ipcRenderer.invoke('project-binding:create-track-with-preset', trackInfo, presetState),
    // Save project tempo to DB - projectId prevents race condition when scanner switches projects
    saveTempo: (tempo: number, projectId?: string, revision?: string, undoStep?: string) =>
      ipcRenderer.invoke('project-binding:save-tempo', tempo, projectId, revision, ...stepArg(undoStep)),
    // Migration 005: Multi-scene support
    createScene: (name: string, color?: string) => ipcRenderer.invoke('project-binding:create-scene', name, color),
    // Migration 073: Transition-as-scene
    createTransitionScene: (fromSceneId: string, toSceneId: string, barLength: number) =>
      ipcRenderer.invoke('project-binding:create-transition-scene', fromSceneId, toSceneId, barLength),
    deleteScene: (sceneId: string) => ipcRenderer.invoke('project-binding:delete-scene', sceneId),
    duplicateScene: (sourceSceneId: string) =>
      ipcRenderer.invoke('project-binding:duplicate-scene', sourceSceneId) as Promise<{
        success: boolean;
        dbScene?: { id: string; name: string; displayName: string | null; position: number };
        engineSceneId?: string | null;
        tracksCopied?: number;
        sampleTracksCopied?: number;
        audioTracksCopied?: number;
        error?: string;
      }>,
    // Track freeze — scene-header ❄ batch (deep-freeze-and-export.md §9)
    // S-255: `operationId` = Freeze ALL's outer busy state (Play blocked across its scenes).
    freezeScene: (sceneId: string, unfreeze?: boolean, operationId?: string) =>
      ipcRenderer.invoke('freeze:scene', { sceneId, unfreeze, ...(operationId ? { operationId } : {}) }) as Promise<{
        success: boolean;
        done?: string[];
        skipped?: string[];
        failed?: string[];
        /** S-040: the typed refusal per failed track (e.g. 'duplicate_sampler'). */
        refusals?: Array<{ label: string; code: string; engineTrackId: string | null }>;
        error?: string;
      }>,
    getSceneFreezeStates: () =>
      ipcRenderer.invoke('freeze:scene-states') as Promise<{
        success: boolean;
        states?: Record<string, { frozen: number; freezable: number }>;
        error?: string;
      }>,
    // Anchor Mix — measure one reference track, move every fader in the scene
    // by the same dB delta. `plan` changes nothing (it renders one track
    // fader-neutral to measure it); `apply` performs the move.
    anchorMixPlan: (params: { targetPeakDb: number; anchorTrackId?: string }) =>
      ipcRenderer.invoke('anchorMix:plan', params) as Promise<AnchorMixPlanResponse>,
    anchorMixApply: (params: { targetPeakDb: number; anchorTrackId?: string }) =>
      ipcRenderer.invoke('anchorMix:apply', params) as Promise<AnchorMixApplyResponse>,
    // §8.1 revision: main pushes this when a sound edit auto-unfroze a track
    // so badges refresh and the user sees WHY the track went live again.
    onFreezeAutoUnfrozen: (
      callback: (payload: { trackId: string; trackName: string; editLabel: string }) => void
    ) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        payload: { trackId: string; trackName: string; editLabel: string }
      ): void => callback(payload);
      ipcRenderer.on('freeze:auto-unfrozen', listener);
      return () => ipcRenderer.removeListener('freeze:auto-unfrozen', listener);
    },
    // Freezing is engine surgery on a live track, so main stops playback
    // first. This is how the user learns their audition stopped ON PURPOSE.
    onFreezePlaybackStopped: (
      callback: (payload: {
        operation: 'freeze' | 'unfreeze';
        label: string;
        decks: string[];
      }) => void
    ) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        payload: { operation: 'freeze' | 'unfreeze'; label: string; decks: string[] }
      ): void => callback(payload);
      ipcRenderer.on('freeze:playback-stopped', listener);
      return () => ipcRenderer.removeListener('freeze:playback-stopped', listener);
    },
    // S-124: main pushes after EACH track's freeze / unfreeze commits (scene ❄,
    // Freeze ALL, agents), so the ❄ counts tick per track, not per batch.
    onFreezeTrackChanged: (callback: (payload: { trackId: string; frozen: boolean }) => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        payload: { trackId: string; frozen: boolean }
      ): void => callback(payload);
      ipcRenderer.on('freeze:track-changed', listener);
      return () => ipcRenderer.removeListener('freeze:track-changed', listener);
    },
    // S-255 (Steve, D-104): the freeze-operation busy state — Play is blocked on every path while
    // it is busy. Main pushes each change; the read is for a surface that mounts mid-freeze.
    getFreezeOperation: () => ipcRenderer.invoke('freeze:operation-state') as Promise<FreezeOperationSnapshot>,
    beginFreezeOperation: (params: { label: string; total: number }) =>
      ipcRenderer.invoke('freeze:operation-begin', params) as Promise<{ success: boolean; operationId?: string }>,
    endFreezeOperation: (operationId: string) =>
      ipcRenderer.invoke('freeze:operation-end', operationId) as Promise<{ success: boolean }>,
    onFreezeOperation: (callback: (snapshot: FreezeOperationSnapshot) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, snapshot: FreezeOperationSnapshot): void => callback(snapshot);
      ipcRenderer.on('freeze:operation', listener);
      return () => ipcRenderer.removeListener('freeze:operation', listener);
    },
    switchActiveScene: (sceneId: string, playbackOwner?: number) =>
      ipcRenderer.invoke('project-binding:switch-active-scene', sceneId, ...(playbackOwner === undefined ? [] : [playbackOwner])),
    // Save chord progression to a specific scene (or active scene if sceneId not provided)
    saveSceneChordProgression: (params: {
      sceneId?: string;
      chordProgression: {
        key: { tonic: string; mode: string };
        chords: Array<{ root: string; quality: string; position: number }>;
        barsPerChord?: number;
        locked?: boolean;
        seed?: number;
      };
      /** A contract description's genre, written in the same step as its key and chords. */
      genre?: string | null;
      /** The undo step of the page action this save belongs to. */
      undoStep?: string;
    }) => ipcRenderer.invoke('project-binding:save-scene-chord-progression', params),
    // Migration 037: Save scene genre
    saveSceneGenre: (sceneId: string, genre: string | null, undoStep?: string) =>
      ipcRenderer.invoke('project-binding:save-scene-genre', sceneId, genre, ...stepArg(undoStep)) as Promise<{ success: boolean; error?: string }>,
    // Migration 043: Save scene contract prompt
    saveSceneContractPrompt: (sceneId: string, prompt: string | null, undoStep?: string) =>
      ipcRenderer.invoke('project-binding:save-scene-contract-prompt', sceneId, prompt, ...stepArg(undoStep)) as Promise<{ success: boolean; error?: string }>,
    // Migration 038: Save extraction audit values
    saveSceneExtractionAudit: (
      sceneId: string,
      extracted: {
        key: string | null;
        progression: string | null;
        bpm: string | null;
        genre: string | null;
      },
      undoStep?: string
    ) =>
      ipcRenderer.invoke('project-binding:save-scene-extraction-audit', sceneId, extracted, ...stepArg(undoStep)) as Promise<{ success: boolean; error?: string }>,
    // Migration 016: Save target scene for right deck
    saveTargetScene: (targetSceneId: string | null) =>
      ipcRenderer.invoke('project-binding:save-target-scene', targetSceneId) as Promise<{ success: boolean; error?: string }>,
    // Migration 024: Update scene generation status
    updateSceneGenerationStatus: (
      sceneId: string,
      status: 'in_progress' | 'success' | 'failed' | null,
      error?: string | null
    ) =>
      ipcRenderer.invoke('project-binding:update-scene-generation-status', sceneId, status, error) as Promise<{ success: boolean; error?: string }>,
  },

  // Deck clip assignment operations (Migration 022: "Everything is Clips" architecture)
  deckAssignment: {
    // Get the active assignment for a specific deck
    getActive: (deckId: 'loop-a' | 'loop-b') =>
      ipcRenderer.invoke('deck-assignment:get-active', deckId) as Promise<{
        success: boolean;
        assignment: {
          id: string;
          projectId: string;
          deckId: string;
          sourceSceneId: string;
          engineFolderId: string | null;
          status: 'queued' | 'loaded' | 'unloaded';
          loadedAt: string | null;
          createdAt: string;
        } | null;
        error?: string;
      }>,

    // Get all active assignments for the current project
    getAllActive: () =>
      ipcRenderer.invoke('deck-assignment:get-all-active') as Promise<{
        success: boolean;
        assignments: Array<{
          id: string;
          projectId: string;
          deckId: string;
          sourceSceneId: string;
          engineFolderId: string | null;
          status: 'queued' | 'loaded' | 'unloaded';
          loadedAt: string | null;
          createdAt: string;
        }>;
        error?: string;
      }>,


    // Mark an assignment as loaded with the engine folder ID
    markLoaded: (assignmentId: string, engineFolderId: string) =>
      ipcRenderer.invoke('deck-assignment:mark-loaded', { assignmentId, engineFolderId }) as Promise<{
        success: boolean;
        assignment?: {
          id: string;
          projectId: string;
          deckId: string;
          sourceSceneId: string;
          engineFolderId: string | null;
          status: 'queued' | 'loaded' | 'unloaded';
          loadedAt: string | null;
          createdAt: string;
        };
        error?: string;
      }>,



    // High-level operation: Load a scene to a deck (creates assignment + engine assignment)
    // This is the main API for the "Everything is Clips" architecture. D-674: loop-a only (main refuses loop-b with
    // DECK_B_RETIRED).
    loadSceneToDeck: (deckId: 'loop-a', sceneId: string) =>
      ipcRenderer.invoke('deck-assignment:load-scene-to-deck', { deckId, sceneId }) as Promise<{
        success: boolean;
        assignment?: {
          id: string;
          projectId: string;
          deckId: string;
          sourceSceneId: string;
          engineFolderId: string | null;
          status: 'queued' | 'loaded' | 'unloaded';
          loadedAt: string | null;
          createdAt: string;
        };
        engineAssigned?: boolean;
        engineError?: string;
        error?: string;
      }>,
  },

  // Crash logging
  getLogPath: () => ipcRenderer.invoke('get-log-path'),
  openLogFolder: () => ipcRenderer.invoke('open-log-folder'),

  // Bridge installer
  bridge: {
    checkInstalled: () => ipcRenderer.invoke('bridge:check-installed'),
    install: (customPath?: string) => ipcRenderer.invoke('bridge:install', customPath),
    uninstall: () => ipcRenderer.invoke('bridge:uninstall'),
    openScriptsFolder: () => ipcRenderer.invoke('bridge:open-scripts-folder'),
    getInstructions: () => ipcRenderer.invoke('bridge:get-instructions')
  },

  // Surge XT management
  surge: {
    checkStatus: () => ipcRenderer.send('check-surge-status'),
    install: () => ipcRenderer.send('install-surge'),
    onStatusUpdate: (callback: (status: any) => void) => {
      const handler = (event: any, status: any) => {
        console.log('Preload: Received surge-status-update:', status);
        callback(status);
      };
      ipcRenderer.on('surge-status-update', handler);
      // Return cleanup function
      return () => ipcRenderer.removeListener('surge-status-update', handler);
    },
    onInstallProgress: (callback: (data: { message: string }) => void) => {
      const handler = (_: any, data: any) => callback(data);
      ipcRenderer.on('surge-install-progress', handler);
      // Return cleanup function
      return () => ipcRenderer.removeListener('surge-install-progress', handler);
    },
    removeListeners: () => {
      ipcRenderer.removeAllListeners('surge-status-update');
      ipcRenderer.removeAllListeners('surge-install-progress');
    }
  },

  // Chat plugin bridge — renderer ↔ main for the agentic chat panel.
  // The AgentLoop runs in main (subprocess spawning is forbidden in renderer);
  // the renderer sends user messages here and subscribes to streaming events.
  chatPlugin: {
    sendMessage: (message: string) => ipcRenderer.invoke('chat-plugin:send-message', message),
    onEvent: (callback: (event: unknown) => void) => {
      const handler = (_e: unknown, event: unknown): void => callback(event);
      ipcRenderer.on('chat-plugin:event', handler);
      return () => ipcRenderer.removeListener('chat-plugin:event', handler);
    },
    // Ships a reply to the model's pending `ask_user` clarification back
    // into the in-flight agent loop — the loop resumes with the response
    // as the tool's stdout. Resolves to {success:false} if the loop
    // already moved on (late delivery is silently dropped).
    sendClarificationResponse: (response: string) =>
      ipcRenderer.invoke('chat-plugin:clarification-response', response),
    // Stop the in-flight agent turn (chat panel stop button). Safe no-op
    // when idle; the loop closes conversation history in a provider-valid
    // shape and replies with a "Stopped" final text.
    stop: () => ipcRenderer.invoke('chat-plugin:stop'),
    // Restored-conversation snapshot for restart hydration — the panel
    // renders the transcript the agent already remembers.
    getHistory: () => ipcRenderer.invoke('chat-plugin:get-history'),
  },

  // Loop project persistence
  loopProject: {
    selectPresetByCategory: (category: string) => ipcRenderer.invoke('loop-project:select-preset-by-category', category),
    shuffleTracktionPreset: (category: string, currentPresetName?: string) =>
      ipcRenderer.invoke('loop-project:shuffle-tracktion-preset', category, currentPresetName),
    updateSceneDisplayName: (sceneId: string, displayName: string | null, undoStep?: string) =>
      ipcRenderer.invoke('loop-project:update-scene-display-name', sceneId, displayName, ...stepArg(undoStep)) as Promise<{ success: boolean; error?: string }>,
  },

  // Audio texture generation
  audioTexture: {
    generate: (request: {
      bpm: number;
      key: string;
      chords: string[];
      description: string;
      bar_count?: number;
      time_sig?: string;
      negative_prompt?: string;
      sceneId?: string;  // Scene ID for organized file naming
    }) => ipcRenderer.invoke('audio-texture:generate', request),
    getStoragePath: () => ipcRenderer.invoke('audio:getStoragePath') as Promise<{
      success: boolean;
      path?: string;
      isProjectRelative?: boolean;
      error?: string;
    }>
  },

  // Contract prompt - AI-powered musical parameter extraction
  contractPrompt: {
    /**
     * Generate contract parameters (BPM, key, style) and chord progression from a natural language prompt.
     * Uses lightweight LLM to extract parameters, then generates chords using the chord progression generator.
     * @param params - The prompt describing the desired music (e.g., "slow dark jazz").
     *   `barsAuthority: 'caller'` makes `bars` authoritative even when the prompt
     *   text names a different count — REQUIRED for stored-prompt regeneration
     *   (bar-selector regen / shuffle), where the stored text may carry a stale
     *   bar count from a previous scene length.
     *   `meterAuthority` / `timeSignature` are the Migration 078 meter twins:
     *   `meterAuthority: 'caller'` + `timeSignature` pin the grid to the given
     *   meter (Meter-selector regen); under the default `'prompt'` authority an
     *   explicit "N/D" in the prompt text may win, surfaced back to the caller
     *   as `effectiveTimeSignature` (the renderer applies it via
     *   scene.setTimeSignature while the scene is track-free — BEFORE
     *   persisting the chords, since a meter change clears the progression).
     *   Omitted `timeSignature` = the scene's stored meter (main-process
     *   lookup via `sceneId`).
     * @returns Promise with the generated parameters and chord progression
     */
    generate: (params: {
      prompt: string;
      bars?: 2 | 4 | 8 | 16;
      sceneId?: string;
      barsAuthority?: 'prompt' | 'caller';
      meterAuthority?: 'prompt' | 'caller';
      timeSignature?: string;
      shuffle?: boolean;
      rerollKey?: boolean;
    }) =>
      ipcRenderer.invoke('contract-prompt:generate', params) as Promise<{
        success: boolean;
        error?: string;
        /** Why the AI service refused, when it did; `error` holds the words. */
        refused?: import('../shared/types/ai-refusal.types').AiRefusal;
        usedDefaults?: boolean;
        parameters?: {
          bpm: number;
          key: { tonic: string; mode: string };
          style: string;
          genre: string | null;
          progression?: string[];
          extracted?: {
            key: string | null;
            progression: string | null;
            bpm: string | null;
            genre: string | null;
          };
        };
        chords?: string[];
        genre?: string | null;
        effectiveBars?: 2 | 4 | 8 | 16;
        effectiveTimeSignature?: string;
      }>
  },

  // Bulk add operations (generate full arrangement in one operation)
  bulkAdd: {
    onProgress: (callback: (progress: {
      phase: 'planning' | 'creating' | 'complete' | 'error';
      currentTrack: number;
      totalTracks: number;
      currentTrackDescription: string;
      message: string;
      sceneId: string;
    }) => void): (() => void) => {
      const handler = (_event: unknown, progress: {
        phase: 'planning' | 'creating' | 'complete' | 'error';
        currentTrack: number;
        totalTracks: number;
        currentTrackDescription: string;
        message: string;
        sceneId: string;
      }): void => {
        callback(progress);
      };
      ipcRenderer.on('bulk-add:progress', handler);
      return () => {
        ipcRenderer.removeListener('bulk-add:progress', handler);
      };
    },
    onTracksPlanned: (callback: (event: {
      plans: Array<{ role: string; description: string; priority: number }>;
      sceneId: string;
    }) => void): (() => void) => {
      const handler = (_event: unknown, event: {
        plans: Array<{ role: string; description: string; priority: number }>;
        sceneId: string;
      }): void => {
        callback(event);
      };
      ipcRenderer.on('bulk-add:tracks-planned', handler);
      return () => {
        ipcRenderer.removeListener('bulk-add:tracks-planned', handler);
      };
    },
    onTrackUpdate: (callback: (event: {
      planIndex: number;
      status: 'creating' | 'completed' | 'failed';
      trackData?: {
        trackId: string;
        trackGuid: string;
        trackName: string;
        role: string;
        prompt: string;
        dbTrackId?: string;
      };
      error?: string;
      sceneId: string;
    }) => void): (() => void) => {
      const handler = (_event: unknown, event: {
        planIndex: number;
        status: 'creating' | 'completed' | 'failed';
        trackData?: {
          trackId: string;
          trackGuid: string;
          trackName: string;
          role: string;
          prompt: string;
        };
        error?: string;
        sceneId: string;
      }): void => {
        callback(event);
      };
      ipcRenderer.on('bulk-add:track-update', handler);
      return () => {
        ipcRenderer.removeListener('bulk-add:track-update', handler);
      };
    },
  },

  // Track mute/solo/volume/output operations (works for both synth and audio tracks)
  // deckContext is optional - when provided, mute/solo is gated by PlaybackRuleEngine
  trackControl: {
    setMute: (params: { trackId: string; muted: boolean; deckContext?: 'loop-a' | 'loop-b' }) =>
      ipcRenderer.invoke('track:setMute', params) as Promise<{ success: boolean; error?: string; blocked?: boolean; reason?: string }>,
    setSolo: (params: { trackId: string; solo: boolean; deckContext?: 'loop-a' | 'loop-b' }) =>
      ipcRenderer.invoke('track:setSolo', params) as Promise<{ success: boolean; error?: string; blocked?: boolean; reason?: string }>,
    /** Set track volume (0-1 range, converted to dB in engine) */
    setVolume: (params: { trackId: string; volume: number; undoStep?: string }) =>
      ipcRenderer.invoke('track:setVolume', params) as Promise<{ success: boolean; error?: string }>,
    /** Set track pan (-1 = left, 0 = center, 1 = right) */
    setPan: (params: { trackId: string; pan: number; undoStep?: string }) =>
      ipcRenderer.invoke('track:setPan', params) as Promise<{ success: boolean; error?: string }>,
  },

  // Audio device management - output device selection
  audioDevice: {
    /**
     * List all available audio output devices
     * @returns Promise with array of available devices
     */
    list: () =>
      ipcRenderer.invoke('audioDevice:list') as Promise<{
        devices: Array<{
          id: string;
          name: string;
          isDefault: boolean;
          isEnabled: boolean;
        }>;
        error?: string;
      }>,
    /**
     * Persist the audio buffer (block) size in samples. Boot-time setting — takes
     * effect on the next engine start; pair with setup.restartAudioEngine() to apply now.
     */
    setBufferSize: (samples: number) =>
      ipcRenderer.invoke('audioDevice:setBufferSize', { samples }) as Promise<{
        success: boolean;
        samples?: number;
        restartRequired?: boolean;
        error?: string;
      }>,

    /**
     * Phase 8.3 — platform-owned audio input device + latency offset.
     * Mirrors the output-device shape so the AudioRoutingPanel can
     * configure both input and output through the same context.
     */
    listInputs: () =>
      ipcRenderer.invoke('audioDevice:listInputs') as Promise<{
        devices: Array<{
          deviceId: string;
          label: string;
          isDefault: boolean;
          channelCount: number;
        }>;
        error?: string;
      }>,
    getCurrentInput: () =>
      ipcRenderer.invoke('audioDevice:getCurrentInput') as Promise<{
        deviceId: string | null;
        label: string | null;
        error?: string;
      }>,
    setInput: (deviceId: string) =>
      ipcRenderer.invoke('audioDevice:setInput', { deviceId }) as Promise<{
        success: boolean;
        error?: string;
      }>,
    /**
     * Subscribe to input-device changes. Fired by the main process every
     * time `audioDevice:setInput` succeeds. Lets consumers (Recorder
     * plugin, Audio Routing UI, etc.) refetch without forcing a restart.
     * Returns an unsubscribe fn.
     */
    onInputDeviceChanged: (callback: (deviceId: string) => void): (() => void) => {
      const handler = (_: unknown, payload: { deviceId: string }): void => {
        callback(payload.deviceId);
      };
      ipcRenderer.on('audioDevice:input-changed', handler);
      return () => {
        ipcRenderer.removeListener('audioDevice:input-changed', handler);
      };
    },
    getRecordingLatencyOffset: () =>
      ipcRenderer.invoke('audioDevice:getRecordingLatencyOffset') as Promise<{
        samples: number;
        measureAgain?: 'oldEngine' | 'otherDevices';
        error?: string;
      }>,
    setRecordingLatencyOffset: (samples: number) =>
      ipcRenderer.invoke('audioDevice:setRecordingLatencyOffset', { samples }) as Promise<{
        success: boolean;
        error?: string;
      }>,

    /**
     * Phase 8.8 — input gain + level meter + auto-set.
     *
     * Gain in dB; engine applies it as a linear multiplier before the
     * always-on -1dBFS hard limiter. Level returned in dBFS for the
     * UI; clipped is a latching flag the user clears explicitly.
     */
    setInputGain: (db: number) =>
      ipcRenderer.invoke('audioDevice:setInputGain', { db }) as Promise<{
        success: boolean;
        db?: number;
        error?: string;
      }>,
    getInputGain: () =>
      ipcRenderer.invoke('audioDevice:getInputGain') as Promise<{
        db: number;
        error?: string;
      }>,
    getInputLevel: () =>
      ipcRenderer.invoke('audioDevice:getInputLevel') as Promise<{
        peakDb: number;
        peakLinear: number;
        clipped: boolean;
        active: boolean;
        error?: string;
      }>,
    clearInputClipIndicator: () =>
      ipcRenderer.invoke('audioDevice:clearInputClipIndicator') as Promise<{
        success: boolean;
        error?: string;
      }>,
    autoSetInputGain: (
      opts: { captureMs?: number; targetDb?: number; noiseFloorDb?: number } = {}
    ) =>
      ipcRenderer.invoke('audioDevice:autoSetInputGain', opts) as Promise<{
        db: number;
        measuredPeakDb?: number;
        adjusted: boolean;
        reason?: string;
        error?: string;
      }>,

    /**
     * Phase 8.9 — pre-record monitor mode. Opens the input device for
     * level metering only (no file writes). Lets the renderer drive a
     * live meter BEFORE the user clicks Record. Idempotent: same
     * device → no-op.
     */
    startInputMonitoring: (deviceId: string) =>
      ipcRenderer.invoke('audioDevice:startInputMonitoring', { deviceId }) as Promise<{
        success: boolean;
        error?: string;
      }>,
    stopInputMonitoring: () =>
      ipcRenderer.invoke('audioDevice:stopInputMonitoring') as Promise<{
        success: boolean;
        error?: string;
      }>,
  },

  // Master monitor - the global, MONITOR-ONLY output FX chain (room correction
  // / headphone virtualization). Never printed to renders, freezes or exports:
  // the chain lives in the engine's audio-device wrapper, downstream of the
  // device sum, and every export path is an offline file render.
  masterMonitor: {
    /**
     * `retryable: true` = the PROBE failed (engine unreachable / RPC timeout),
     * so `available` is unknown, not false. Re-probe; never hide on it.
     */
    getStatus: () =>
      ipcRenderer.invoke('masterMonitor:getStatus') as Promise<{
        available: boolean;
        fxCount: number;
        latencySamples: number;
        error?: string;
        retryable?: boolean;
      }>,
    listFx: () =>
      ipcRenderer.invoke('masterMonitor:listFx') as Promise<{
        available: boolean;
        fx: MasterMonitorFxEntry[];
        error?: string;
        retryable?: boolean;
      }>,
    getLevels: () =>
      ipcRenderer.invoke('masterMonitor:getLevels') as Promise<{
        leftDb: number;
        rightDb: number;
        active: boolean;
      }>,
    loadFx: (pluginId: string, index?: number) =>
      ipcRenderer.invoke('masterMonitor:loadFx', { pluginId, index }) as Promise<{
        success: boolean;
        index?: number;
        error?: string;
      }>,
    removeFx: (index: number) =>
      ipcRenderer.invoke('masterMonitor:removeFx', { index }) as Promise<{
        success: boolean;
        error?: string;
      }>,
    moveFx: (fromIndex: number, toIndex: number) =>
      ipcRenderer.invoke('masterMonitor:moveFx', { fromIndex, toIndex }) as Promise<{
        success: boolean;
        error?: string;
      }>,
    setFxEnabled: (index: number, enabled: boolean) =>
      ipcRenderer.invoke('masterMonitor:setFxEnabled', { index, enabled }) as Promise<{
        success: boolean;
        error?: string;
      }>,
    showFxEditor: (index: number) =>
      ipcRenderer.invoke('masterMonitor:showFxEditor', { index }) as Promise<{
        success: boolean;
        error?: string;
      }>,
    /** Persist whatever the plugin's own editor changed (e.g. a SoundID profile). */
    captureState: () =>
      ipcRenderer.invoke('masterMonitor:captureState') as Promise<{
        success: boolean;
        error?: string;
      }>,
    applyPersisted: () =>
      ipcRenderer.invoke('masterMonitor:applyPersisted') as Promise<{
        restored: number;
        missing: string[];
        available: boolean;
        stateUnapplied?: string[];
        unconfirmed?: string[];
        alreadyPopulated?: boolean;
        error?: string;
      }>,
    /**
     * The engine's chain changed (any source: drawer, agent tool, the boot
     * restore, a load that finished late). Main forwards every engine event
     * as `engine:<name>`; this is `masterMonitorChanged` { op }.
     */
    onChanged: (callback: (data: { op?: string }) => void): (() => void) => {
      const handler = (_: unknown, data: { op?: string } | undefined): void => callback(data ?? {});
      ipcRenderer.on('engine:masterMonitorChanged', handler);
      return () => ipcRenderer.removeListener('engine:masterMonitorChanged', handler);
    },
    syncChannels: () =>
      ipcRenderer.invoke('masterMonitor:syncChannels') as Promise<{
        success: boolean;
        error?: string;
      }>,
    listAvailableFx: () =>
      ipcRenderer.invoke('masterMonitor:listAvailableFx') as Promise<{
        fx: InstrumentDescriptor[];
        notReady?: boolean;
        error?: string;
      }>,
    rescanAvailableFx: () =>
      ipcRenderer.invoke('masterMonitor:rescanAvailableFx') as Promise<{
        fx: InstrumentDescriptor[];
        error?: string;
      }>,
  },

  // Audio routing - multi-mode output routing (Solo/Audience/Stream)
  audioRouting: {
    /**
     * Get device capabilities (channel count, available pairs)
     * @param deviceId - Device ID to query
     * @returns Device capabilities including channel pairs
     */
    getDeviceCapabilities: (deviceId: string) =>
      ipcRenderer.invoke('audioRouting:getDeviceCapabilities', { deviceId }) as Promise<{
        success: boolean;
        data?: import('../shared/types/audio-routing.types').AudioDeviceCapabilities;
        error?: string;
      }>,
    /**
     * Apply audio routing configuration to all decks
     * @param config - Full audio routing configuration
     * @returns Success status
     */
    applyConfig: (config: import('../shared/types/audio-routing.types').AudioRoutingConfig) =>
      ipcRenderer.invoke('audioRouting:applyConfig', config) as Promise<{
        success: boolean;
        error?: string;
        /** What the engine refused for, where the app knows it (services/engine-refusal.ts). */
        cause?: string;
      }>,
    /**
     * Get current audio routing configuration from store
     * @returns Current configuration or default
     */
    getConfig: () =>
      ipcRenderer.invoke('audioRouting:getConfig') as Promise<{
        success: boolean;
        data?: import('../shared/types/audio-routing.types').AudioRoutingConfig;
        error?: string;
      }>,
    /**
     * Phase 8.3 — probe round-trip mic-to-output latency. Engine
     * records ~captureMs from the configured input, decodes in-process
     * via wav-internals, and finds the first sample exceeding the
     * noise-floor threshold. Persists the result + returns it.
     */
    probeMicLatency: () =>
      ipcRenderer.invoke('audioRouting:probeMicLatency') as Promise<{
        samples: number;
        message?: string;
        error?: string;
      }>,
    /**
     * Switch the engine's hardware output to the macOS system-default
     * device (follow-system-default). `switched: false` = already on it.
     */
    useSystemDefault: () =>
      ipcRenderer.invoke('audioRouting:useSystemDefault') as Promise<{
        success: boolean;
        switched?: boolean;
        deviceName?: string;
        error?: string;
      }>,
  },

  // Audio track database operations (Migration 009)
  audioTrack: {
    getByProject: () => ipcRenderer.invoke('audio-track:get-by-project'),
    /**
     * Load audio tracks from database to the legacy engine
     * @param sceneId - Optional scene ID to filter tracks. If not provided, loads all tracks.
     * @returns Promise with result including tracksLoaded count
     */
    loadToEngine: (sceneId?: string) =>
      ipcRenderer.invoke('audio-track:load-to-engine', sceneId) as Promise<{
        success: boolean;
        tracksLoaded: number;
        totalTracks?: number;
        error?: string;
        errors?: string[];
      }>
  },

  // S-484: Settings → Diagnostics (the engine core's diagnostic log)
  /** S-550 (A5): "Open a copy in the new engine…": the dry run first, then the copy (each a click; never an agent's). */
  convertCopy: {
    dryRun: (projectId: string) => ipcRenderer.invoke('convertCopy:dry-run', projectId),
    make: (projectId: string) => ipcRenderer.invoke('convertCopy:make', projectId),
    cancel: () => ipcRenderer.invoke('convertCopy:cancel'),
  },
  /**
   * The Video tab: the film of the open song, its clips, and where the ready files will stand.
   * The channel's name is written out: this file runs alone in the window and may load no module of the app.
   */
  songVisuals: {
    read: () => ipcRenderer.invoke('songVisuals:read'),
    chooseFilm: () => ipcRenderer.invoke('songVisuals:chooseFilm'),
    takeFilm: (source: string, sceneId?: string) => ipcRenderer.invoke('songVisuals:takeFilm', source, sceneId ?? null),
    layAlong: () => ipcRenderer.invoke('songVisuals:layAlong'),
    still: (sceneId: string) => ipcRenderer.invoke('songVisuals:still', sceneId),
    frame: (film: string, atMs: number) => ipcRenderer.invoke('songVisuals:frame', film, atMs),
    checkAddress: () => ipcRenderer.invoke('songVisuals:checkAddress'),
    change: (change: SongVisualsChange) => ipcRenderer.invoke('songVisuals:change', change),
    forget: () => ipcRenderer.invoke('songVisuals:forget'),
    stop: () => ipcRenderer.invoke('songVisuals:stop'),
    revealFolder: () => ipcRenderer.invoke('songVisuals:revealFolder'),
    onProgress: (callback: (progress: SongVisualsProgress) => void) => heard('songVisuals:progress', callback),
    // A file dropped on the window: where it is on this computer ('' for one that is not a file of the disk).
    pathOfFile: (file: File) => {
      try {
        return webUtils.getPathForFile(file);
      } catch {
        return '';
      }
    },
  },
  diagnostics: {
    getState: () => ipcRenderer.invoke('diagnostics:get-state'),
    setMode: (mode: 'off' | 'normal' | 'verbose') => ipcRenderer.invoke('diagnostics:set-mode', mode),
    saveBundle: (opts: { includeNames: boolean }) => ipcRenderer.invoke('diagnostics:save-bundle', opts),
  },

  // Logging management
  logging: {
    getPath: () => ipcRenderer.invoke('logging:get-path'),
    getDirectory: () => ipcRenderer.invoke('logging:get-directory'),
    openFolder: () => ipcRenderer.invoke('logging:open-folder'),
    isEnabled: () => ipcRenderer.invoke('logging:is-enabled'),
    enable: () => ipcRenderer.invoke('logging:enable'),
    disable: () => ipcRenderer.invoke('logging:disable'),
    clear: () => ipcRenderer.invoke('logging:clear'),
    // Tagged logging for Claude Code debugging
    tag: (tag: string, ...args: any[]) => {
      ipcRenderer.send('renderer-log', {
        level: 'log',
        ts: Date.now(),
        tag,
        payload: args.map(a =>
          a instanceof Error
            ? { __err: true, message: a.message, stack: a.stack }
            : a
        ),
      });
    }
  },

  // Engine state (event-driven state sync)
  engineState: {
    /** Get current cached engine state */
    getState: () => ipcRenderer.invoke('engine:getState') as Promise<{
      success: boolean;
      state?: import('../main/services/engine-state-manager').EngineState;
      error?: string;
    }>,
    /** Force refresh state from engine */
    refreshState: () => ipcRenderer.invoke('engine:refreshState') as Promise<{
      success: boolean;
      state?: import('../main/services/engine-state-manager').EngineState;
      error?: string;
    }>,
    /** Subscribe to state changes from engine */
    onStateChanged: (callback: (state: import('../main/services/engine-state-manager').EngineState) => void) => {
      const handler = (_: unknown, state: import('../main/services/engine-state-manager').EngineState) => callback(state);
      ipcRenderer.on('engine:stateChanged', handler);
      return () => ipcRenderer.removeListener('engine:stateChanged', handler);
    },
    /** Subscribe to track state changes (for efficient partial updates) */
    onTrackStateChanged: (callback: (data: {
      trackId: string;
      property: 'muted' | 'solo' | 'volume' | 'pan';
      value: boolean | number;
      track: import('../main/services/engine-state-manager').EngineTrackState;
    }) => void) => {
      const handler = (_: unknown, data: any) => callback(data);
      ipcRenderer.on('engine:trackStateChanged', handler);
      return () => ipcRenderer.removeListener('engine:trackStateChanged', handler);
    },
    /** Subscribe to deck state changes */
    onDeckStateChanged: (callback: (data: {
      deckId: string;
      property: 'playing' | 'muted' | 'bpm';
      value: boolean | number;
      deck: import('../main/services/engine-state-manager').EngineDeckState;
    }) => void) => {
      const handler = (_: unknown, data: any) => callback(data);
      ipcRenderer.on('engine:deckStateChanged', handler);
      return () => ipcRenderer.removeListener('engine:deckStateChanged', handler);
    },
    /** Subscribe to performance-deck (loop-b) state changes — Phase 3 #1 push channel */
    onPerformanceDeckStateChanged: (callback: (data: {
      property: 'playing' | 'queuedLoop' | 'outputChannels';
      value?: unknown;
      sceneId?: string;
      filePath?: string;
      deck?: import('../main/services/engine-state-manager').EngineDeckState;
    }) => void) => {
      const handler = (_: unknown, data: any) => callback(data);
      ipcRenderer.on('engine:performanceDeckStateChanged', handler);
      return () => ipcRenderer.removeListener('engine:performanceDeckStateChanged', handler);
    },
    /** Subscribe to playback stall events (watchdog detected audio not flowing) */
    onPlaybackStalled: (callback: (data: { deckId: string; reason: string }) => void) => {
      const handler = (_: unknown, data: { deckId: string; reason: string }) => callback(data);
      ipcRenderer.on('engine:playbackStalled', handler);
      return () => ipcRenderer.removeListener('engine:playbackStalled', handler);
    },
    /** Subscribe to project loaded events */
    onProjectLoaded: (callback: (state: import('../main/services/engine-state-manager').EngineState) => void) => {
      const handler = (_: unknown, state: import('../main/services/engine-state-manager').EngineState) => callback(state);
      ipcRenderer.on('engine:projectLoaded', handler);
      return () => ipcRenderer.removeListener('engine:projectLoaded', handler);
    },
    /** Subscribe to graph ready events (audio engine prepared for instant playback) */
    onGraphReady: (callback: (data: { graphReady: boolean }) => void) => {
      const handler = (_: unknown, data: { graphReady: boolean }) => callback(data);
      ipcRenderer.on('engine:graphReady', handler);
      return () => ipcRenderer.removeListener('engine:graphReady', handler);
    },
    /** Subscribe to project loading state changes (for spinner overlay) */
    onProjectLoadingState: (callback: (data: { loading: boolean; saving?: true; here?: true; progress?: { doneBytes: number; totalBytes: number } }) => void) => {
      const handler = (_: unknown, data: { loading: boolean; saving?: true; here?: true; progress?: { doneBytes: number; totalBytes: number } }) => callback(data);
      ipcRenderer.on('project:loadingState', handler);
      return () => ipcRenderer.removeListener('project:loadingState', handler);
    }
  },

  // Setup and system checks
  setup: {
    linuxSurgeSetup: process.platform === 'linux',
    /** The OS the app runs on (for OS-specific words and actions in the UI). */
    platform: process.platform,
    /** E12: open the system's sound settings (macOS Sound, Windows Sound, a Linux desktop's sound settings). */
    openSoundSettings: () =>
      ipcRenderer.invoke('system:openSoundSettings') as Promise<{ opened: boolean; via?: string; error?: string }>,
    /** Whether this app has the tool port (MCP), or another program on this computer. */
    toolPortStatus: () =>
      ipcRenderer.invoke('setup:tool-port-status') as Promise<import('../shared/types/tool-port').ToolPortStatus>,
    /** Where the MCP discovery file is written, as shown to the user (shared/paths getRuntimeDir's rule). */
    mcpDiscoveryFileHint: process.platform === 'linux'
      ? mcpDiscoveryHintFromArgv(process.argv)
      : '~/.signals-and-sorcery/mcp.json',
    checkSurgeXt: () => ipcRenderer.invoke('setup:check-surge-xt'),
    rescanSurgeXt: () => ipcRenderer.invoke('setup:rescan-surge-xt'),
    checkPresets: () => ipcRenderer.invoke('setup:check-presets'),
    /** S-702: the preset install attempt finished (it runs after the window opens); re-read checkPresets. */
    onPresetsStatusChanged: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on('setup:presets-status-changed', handler);
      return () => ipcRenderer.removeListener('setup:presets-status-changed', handler);
    },
    checkStemModel: (): Promise<StemModelStatus> => ipcRenderer.invoke('setup:check-stem-model'),
    installStemModel: (): Promise<StemModelInstallResult> => ipcRenderer.invoke('setup:install-stem-model'),
    cancelStemModelInstall: (): Promise<boolean> => ipcRenderer.invoke('setup:cancel-stem-model-install'),
    checkAudioTool: () => ipcRenderer.invoke('setup:check-audio-tool'),
    installAudioTool: () => ipcRenderer.invoke('setup:install-audio-tool'),
    reinstallAudioTool: () => ipcRenderer.invoke('setup:reinstall-audio-tool'),
    installBundledDeps: () => ipcRenderer.invoke('setup:install-bundled-deps'),
    // Audio Engine management
    checkAudioEngine: () => ipcRenderer.invoke('setup:check-audio-engine'),
    startAudioEngine: () => ipcRenderer.invoke('setup:start-audio-engine'),
    stopAudioEngine: () => ipcRenderer.invoke('setup:stop-audio-engine'),
    restartAudioEngine: () => ipcRenderer.invoke('setup:restart-audio-engine')
  },

  // Analytics event firing from renderer. Fire-and-forget — the handlers in
  // setup-handlers.ts swallow errors so renderer code can call these without
  // try/catch.
  analytics: {
    wizardStarted: () => ipcRenderer.invoke('analytics:wizard-started'),
    wizardCompleted: () => ipcRenderer.invoke('analytics:wizard-completed'),
    wizardStep: (step: string) => ipcRenderer.invoke('analytics:wizard-step', step),
    signupGateShown: (variant?: string) => ipcRenderer.invoke('analytics:signup-gate-shown', variant),
    signupBrowserAbandoned: () => ipcRenderer.invoke('analytics:signup-browser-abandoned')
  },

  // (DeclarAgent retired in Commit D — the native MCP server runs in
  // the main process; renderer doesn't need to query its status.)

  // Synth track to engine sync
  synthTrack: {
    /**
     * Load synth tracks from database to the legacy engine
     * @param sceneId - Optional scene ID to filter tracks. If not provided, loads all tracks.
     * @returns Promise with result including tracksLoaded count
     */
    loadToEngine: (sceneId?: string) =>
      ipcRenderer.invoke('synth-track:load-to-engine', sceneId) as Promise<{
        success: boolean;
        tracksLoaded: number;
        totalTracks?: number;
        error?: string;
        errors?: string[];
        missingPlugins?: Array<{
          pluginId: string;
          requiresRuntime: boolean;
          trackIds: string[];
          audioTrackIds: string[];
        }>;
      }>,

    /**
     * Invalidate the engine track map and force full reload on next scene switch.
     * Call this after generating new tracks to ensure scene switching works correctly.
     */
    invalidateEngineMap: () =>
      ipcRenderer.invoke('synth-track:invalidate-engine-map') as Promise<{ success: boolean }>,


    /**
     * Lightweight post-bulk-add sync: updates track ID mappings and activates
     * the scene without restructuring the audio graph (preserves playback).
     */
    syncBulkTracks: (sceneId: string) =>
      ipcRenderer.invoke('synth-track:sync-bulk-tracks', sceneId) as Promise<{
        success: boolean;
        matchedTracks?: number;
        error?: string;
      }>,

    /**
     * Listen for notification that all synth tracks have finished loading to the engine.
     * Resolves a race condition where the UI snapshots partial engine state on startup.
     */
    onSynthTracksLoaded: (callback: (data: { sceneId: string; tracksLoaded: number }) => void) => {
      const handler = (_: Electron.IpcRendererEvent, data: { sceneId: string; tracksLoaded: number }): void => callback(data);
      ipcRenderer.on('synth-tracks-loaded-to-engine', handler);
      return () => { ipcRenderer.removeListener('synth-tracks-loaded-to-engine', handler); };
    },
  },

  // The binding state the renderer polls, the project list and open / new / remove (S-591C: no legacy binding).
  binding: {
    getState: () => ipcRenderer.invoke('binding:getState'),
    launchProject: () => ipcRenderer.invoke('binding:launchProject'),
    // Project Selector methods
    listProjects: () => ipcRenderer.invoke('binding:listProjects'),
    /** S-483 (re-read S-E): the core library index changed after a background rebuild; the list may reload. */
    onLibraryChanged: (callback: () => void): (() => void) => {
      const handler = (): void => callback();
      ipcRenderer.on('library:changed', handler);
      return () => ipcRenderer.removeListener('library:changed', handler);
    },
    openProject: (projectId: string) => ipcRenderer.invoke('binding:openProject', projectId),
    removeProject: (projectId: string) => ipcRenderer.invoke('binding:removeProject', projectId),
    newProject: (options?: { name?: string }) => ipcRenderer.invoke('binding:newProject', options),
    // Export to Ableton: scene/project → WAV + MIDI + scene.json bundle folder
    // for the sas-ableton-extension. Folder destination is chosen via dialog.
    exportSceneToAbleton: (projectId: string, sceneId: string) =>
      ipcRenderer.invoke('ableton:exportScene', projectId, sceneId) as Promise<{
        success: boolean; outputDir?: string; sceneCount?: number; trackCount?: number; warnings: string[]; error?: string; canceled?: boolean;
      }>,
    exportProjectToAbleton: (projectId: string) =>
      ipcRenderer.invoke('ableton:exportProject', projectId) as Promise<{
        success: boolean; outputDir?: string; sceneCount?: number; trackCount?: number; warnings: string[]; error?: string; canceled?: boolean;
      }>,
    // Project Document model (migration 067): Save / Save As / Open over .sasproj
    saveProject: (projectId: string, revision?: string) => ipcRenderer.invoke('project:save', ...saveArgs(projectId, revision)) as Promise<{
      success: boolean; filePath?: string; error?: string; engineSaveWarning?: string;
    }>,
    saveProjectAs: (projectId: string, revision?: string) => ipcRenderer.invoke('project:saveAs', ...saveArgs(projectId, revision)) as Promise<{
      success: boolean; projectId?: string; bindingRevision?: string; cancelled?: boolean; filePath?: string; documentPath?: string; error?: string; warnings?: string[]; engineSaveWarning?: string;
      /** The copy took the name of an existing project, which the user confirmed replacing. */
      replaced?: boolean;
    }>,
    /** The open project as one file (`Song.sasproject.zip`); main asks where. */
    exportProjectFile: () => ipcRenderer.invoke('project:exportFile') as Promise<{
      success: boolean; cancelled?: boolean; filePath?: string; warnings?: string[]; errorCode?: string; error?: string;
    }>,
    /** End the Save As that the window waits for. `ended` false: it was finished already. */
    cancelSaveAs: () => ipcRenderer.invoke('project:cancelSaveAs') as Promise<{ success: boolean; ended?: boolean; error?: string }>,
    // S-527: a core project's "Empty set-aside edits…" (main asks the confirm naming files and bytes).
    emptyCoreProjectTrash: () => ipcRenderer.invoke('coreProject:emptyTrash') as Promise<{
      success: boolean; cancelled?: boolean; files?: number; bytes?: number; errorCode?: string; userMessage: string;
    }>,
    // S-533: restart the engine core's plugin host when it is down (never forced).
    restartCorePluginHost: () => ipcRenderer.invoke('coreProject:restartPluginHost') as Promise<{
      success: boolean; errorCode?: string; userMessage: string;
    }>,
    // Named openProjectFile to avoid colliding with openProject(projectId) above.
    openProjectFile: () => ipcRenderer.invoke('project:open') as Promise<{
      success: boolean; projectId?: string; projectName?: string;
      outcome?: 'switched' | 'imported';
      error?: string; mayWorkLater?: true; warnings?: string[];
      missingPlugins?: Array<{ pluginId: string; displayName: string; version: string; sourceUrl: string | null; generatorType: string }>;
    }>,
    /**
     * Subscribe to `.sas` document-write progress (pushed from exportProject
     * via the `project:save-progress` channel). `active: true` fires when a
     * write starts, `active: false` when it lands — drives the blocking
     * "Saving Project…" modal. Returns a cleanup function.
     */
    onSaveProgress: (callback: (data: { active: boolean; projectId?: string; filePath?: string }) => void): (() => void) => {
      const handler = (_: unknown, data: { active: boolean; projectId?: string; filePath?: string }): void => callback(data);
      ipcRenderer.on('project:save-progress', handler);
      return () => ipcRenderer.removeListener('project:save-progress', handler);
    },
  },

  // Multi-deck audio operations
  deck: {
    /** List all decks with their current state */
    list: () => ipcRenderer.invoke('deck:list'),
    /** Get state of a specific deck */
    getState: (deckId: string) => ipcRenderer.invoke('deck:getState', { deckId }),
    /** Start playback on a deck with optional scene ID for track muting */
    play: (deckId: string, contentId?: string, contentType?: 'scene', fromPage?: boolean) =>
      ipcRenderer.invoke('deck:play', { deckId, contentId, contentType, ...(fromPage ? { fromPage } : {}) }),
    /** Set the active scene for a deck (for track muting when switching while playing) */
    // S-390: `trigger` = the intent a UI reaction answers (main attributes the write to it).
    setActiveScene: (deckId: string, contentId: string, contentType: 'scene', trigger?: IntentTrigger, playbackOwner?: number) =>
      ipcRenderer.invoke('deck:setActiveScene', { deckId, contentId, contentType, ...(playbackOwner !== undefined ? { playbackOwner } : {}), ...(trigger ? { trigger } : {}) }),
    /** Stop playback on a deck */
    stop: (deckId: string) => ipcRenderer.invoke('deck:stop', { deckId }),
    /** Stop all decks */
    stopAll: () => ipcRenderer.invoke('deck:stopAll'),
    /** Set loop length in bars for a deck */
    setLoopBars: (deckId: string, bars: number) => ipcRenderer.invoke('deck:setLoopBars', { deckId, bars }),
    /** Get current phase within deck's loop */
    getPhase: (deckId: string) => ipcRenderer.invoke('deck:getPhase', { deckId }),
    // S-921 (D-726): loop-a's playing scene and its queued scene (a switch waits for the loop's end)
    getSceneQueue: () => ipcRenderer.invoke('deck:getSceneQueue'),
    onSceneQueueChanged: (callback: (data: SceneQueueSnapshotWire) => void) => {
      const handler = (_: unknown, data: SceneQueueSnapshotWire) => callback(data);
      ipcRenderer.on('deck:scene-queue-changed', handler);
      return () => ipcRenderer.removeListener('deck:scene-queue-changed', handler);
    },
    /** Set BPM for a specific deck */
    setBPM: (deckId: string, bpm: number) => ipcRenderer.invoke('deck:setBPM', { deckId, bpm }),
    /** Set global BPM (all decks) */
    setGlobalBPM: (bpm: number, undoStep?: string) => ipcRenderer.invoke('deck:setGlobalBPM', { bpm, ...(undoStep === undefined ? {} : { undoStep }) }),
    /** Get BPM lock status - BPM is locked when scenes/transitions exist */
    getBpmLockStatus: () => ipcRenderer.invoke('deck:getBpmLockStatus') as Promise<{
      success: boolean;
      lockStatus: {
        isLocked: boolean;
        currentBpm: number | null;
        sceneCount: number;
        transitionCount: number;
      } | null;
      error?: string;
    }>,
    /** Add a track to a deck */
    addTrack: (trackId: string, deckId: string) => ipcRenderer.invoke('deck:addTrack', { trackId, deckId }),
    /** Set output device for a deck */
    setOutputDevice: (deckId: string, deviceId: string) => ipcRenderer.invoke('deck:setOutputDevice', { deckId, deviceId }),
    /** Mute a deck */
    mute: (deckId: string) => ipcRenderer.invoke('deck:mute', { deckId }),
    /** Unmute a deck */
    unmute: (deckId: string) => ipcRenderer.invoke('deck:unmute', { deckId }),
    /** Subscribe to deck phase updates */
    onPhaseUpdate: (callback: (data: { deckId: string; phase: number; currentBar: number; currentBeat: number }) => void) => {
      const handler = (_: unknown, data: { deckId: string; phase: number; currentBar: number; currentBeat: number }) => callback(data);
      ipcRenderer.on('deck:phase-update', handler);
      return () => ipcRenderer.removeListener('deck:phase-update', handler);
    },
    /** Subscribe to deck loop boundary events */
    onLoopBoundary: (callback: (data: { deckId: string; loopCount: number; boundaryTime: number }) => void) => {
      const handler = (_: unknown, data: { deckId: string; loopCount: number; boundaryTime: number }) => callback(data);
      ipcRenderer.on('deck:loop-boundary', handler);
      return () => ipcRenderer.removeListener('deck:loop-boundary', handler);
    }
  },

  // Clip Launcher operations (Native the legacy engine Clip Launcher)
  clipLauncher: {
    /** Check if clip launcher mode is enabled */
    isEnabled: () =>
      ipcRenderer.invoke('clipLauncher:isEnabled') as Promise<{ enabled: boolean }>,
    /** Get current launch quantisation type */
    getQuantisation: () =>
      ipcRenderer.invoke('clipLauncher:getQuantisation') as Promise<{ quantisation: string }>,
  },

  // Transition operations (Migration 013)
  transition: {
    /**
     * Subscribe to transition render-lock broadcasts. Fires on render-started,
     * render-progress (per stage), and render-finished. Used by the play-button
     * disable hook in `useTransitionRenderState`. (The legacy transition CRUD /
     * plan-edit IPCs were removed in the Phase 3 legacy-transition teardown;
     * this render-lock subscription is the generalized render-progress channel
     * shared with scene-mastering, and is the only surviving member.)
     *
     * @returns Cleanup function that removes the listener.
     */
    onRenderLockEvent: (callback: (data: {
      type: 'transition:render-started' | 'transition:render-progress' | 'transition:render-finished';
      transitionId?: string;
      stage?: string;
      detail?: string;
      success?: boolean;
      error?: string;
      kind?: 'transition' | 'scene-mastering';
    }) => void): (() => void) => {
      const handler = (_: unknown, data: {
        type: 'transition:render-started' | 'transition:render-progress' | 'transition:render-finished';
        transitionId?: string;
        stage?: string;
        detail?: string;
        success?: boolean;
        error?: string;
        kind?: 'transition' | 'scene-mastering';
      }): void => callback(data);
      ipcRenderer.on('transition:render-lock-event', handler);
      return () => ipcRenderer.removeListener('transition:render-lock-event', handler);
    },
  },

  // ----------------------------------------------------------------
  // Scene render-config (Migration 058)
  //
  // Per-scene mastering chain (gain + brick limiter; future: compressor,
  // EQ, …) applied as a destructive post-render pass on top of the
  // legacy-engine-rendered WAV. The dropdown panel on PerformanceSceneCard
  // calls these.
  // ----------------------------------------------------------------
  scene: {
    /** The 3D Glyph of every scene of the open project, by the scene's id. */
    getGlyphs: () => ipcRenderer.invoke('scene:getGlyphs') as Promise<Record<string, CompiledLabGlyph>>,
    /**
     * Read the bar length (loop_sections.length_bars) of a scene.
     * Returns 2, 4, or 8 (validated by migration 059's CHECK trigger).
     */
    getBars: (sceneId: string) =>
      ipcRenderer.invoke('scene:getBars', sceneId) as Promise<{
        success: boolean;
        bars?: number;
        error?: string;
      }>,

    /**
     * Set the bar length (loop_sections.length_bars) for a scene.
     * Allowed values: {2, 4, 8, 16}. The scene's tracks and notes are kept.
     * If the value actually changes and the scene has a chord progression,
     * the chord progression is dropped (`chordProgressionCleared: true`)
     * so the next contract regen creates a correctly-sized one.
     */
    setBars: (sceneId: string, bars: 2 | 4 | 8 | 16, undoStep?: string) =>
      ipcRenderer.invoke('scene:setBars', sceneId, bars, ...stepArg(undoStep)) as Promise<{
        success: boolean;
        bars?: number;
        chordProgressionCleared?: boolean;
        error?: string;
      }>,

    /**
     * Set (or clear, with null) a scene's EPHEMERAL sub-loop window (loop
     * markers). Session-only playback state — never persisted, zero effect
     * on renders/freeze/bounce. Bars are 0-based, endBar exclusive, min one
     * bar; a full-scene range normalizes to cleared (range: null).
     */
    setLoopRange: (sceneId: string, range: { startBar: number; endBar: number } | null) =>
      ipcRenderer.invoke('scene:setLoopRange', sceneId, range) as Promise<{
        success: boolean;
        range?: { startBar: number; endBar: number } | null;
        sceneBars?: number;
        error?: string;
      }>,

    /**
     * Batch-read the ephemeral sub-loop windows for a set of scenes (renderer
     * hydration after mount/project switch — the ranges live in main-process
     * memory). Missing/cleared scenes come back as null.
     */
    getLoopRanges: (sceneIds: string[]) =>
      ipcRenderer.invoke('scene:getLoopRanges', sceneIds) as Promise<{
        success: boolean;
        ranges?: Record<string, { startBar: number; endBar: number } | null>;
        error?: string;
      }>,

    /**
     * Read the time signature (loop_sections.time_signature, Migration 078)
     * of a scene. Returns canonical "N/D" (e.g. '4/4', '3/4', '6/8').
     */
    getTimeSignature: (sceneId: string) =>
      ipcRenderer.invoke('scene:getTimeSignature', sceneId) as Promise<{
        success: boolean;
        timeSignature?: string;
        error?: string;
      }>,

    /**
     * Set the time signature for a scene. Allowed values: the curated
     * ALLOWED_TIME_SIGNATURES list (shared/utils/time-signature.ts). Refused
     * if the scene already has tracks (the meter is locked with the
     * contract). If the value actually changes and the scene has a chord
     * progression, the progression is dropped
     * (`chordProgressionCleared: true`) so the next contract regen creates a
     * correctly-shaped slot grid.
     */
    // S-374 (D-166): a whole scene's level (dB, −60..+6; absent = 0) — the scene card's fader + meter.
    getLevels: () =>
      ipcRenderer.invoke('scene:getLevels') as Promise<{
        success: boolean;
        supported?: 'unknown' | 'yes' | 'no';
        levels?: Record<string, number>;
        /** D-167: the legacy arrangement scene gain included in `levels`, per scene. */
        legacy?: Record<string, number>;
        /** D-167: each level as the contract's SceneGain (the arrangement's section badge). */
        gains?: Record<string, SceneGain>;
        error?: string;
      }>,

    setLevel: (sceneId: string, levelDb: number, undoStep?: string) =>
      ipcRenderer.invoke('scene:setLevel', sceneId, levelDb, ...stepArg(undoStep)) as Promise<{
        success: boolean;
        levelDb?: number;
        error?: string;
      }>,

    /** One interest in the card meters' stream (refcounted in main; a reload drops it). */
    acquireLevelStream: () => ipcRenderer.invoke('scene:acquireLevelStream') as Promise<{ success: boolean }>,
    releaseLevelStream: () => ipcRenderer.invoke('scene:releaseLevelStream') as Promise<{ success: boolean }>,

    /** The card meters' frames, keyed by DB scene id. Returns an unsubscribe. */
    onLevels: (
      callback: (push: { levels: Record<string, { leftDb: number; rightDb: number; clipped: boolean }> }) => void
    ): (() => void) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        push: { levels: Record<string, { leftDb: number; rightDb: number; clipped: boolean }> }
      ): void => callback(push);
      ipcRenderer.on('scene:levels', handler);
      return (): void => {
        ipcRenderer.removeListener('scene:levels', handler);
      };
    },

    setTimeSignature: (sceneId: string, timeSignature: string, undoStep?: string) =>
      ipcRenderer.invoke('scene:setTimeSignature', sceneId, timeSignature, ...stepArg(undoStep)) as Promise<{
        success: boolean;
        timeSignature?: string;
        chordProgressionCleared?: boolean;
        error?: string;
        reason?: 'no_project' | 'unsupported_time_signature' | 'has_tracks' | 'not_found';
      }>,


  },

  // Sample Pack download operations
  samplePack: {
    /** Get available sample packs */
    getAvailablePacks: () =>
      ipcRenderer.invoke('sample-pack:get-available-packs') as Promise<
        Array<import('../shared/types/sample-pack.types').SamplePackMetadata>
      >,
    /** Check if a pack is installed */
    isPackInstalled: (packId: string) =>
      ipcRenderer.invoke('sample-pack:is-pack-installed', packId) as Promise<boolean>,
    /** Deep installation check: verifies flag AND actual DB sample count */
    checkInstallation: (packId: string) =>
      ipcRenderer.invoke('sample-pack:check-installation', packId) as Promise<
        import('../shared/types/sample-pack.types').SamplePackInstallCheck
      >,
    /** Get installation info for a pack */
    getPackInstallInfo: (packId: string) =>
      ipcRenderer.invoke('sample-pack:get-pack-install-info', packId) as Promise<
        import('../shared/types/sample-pack.types').SamplePackInstallInfo | null
      >,
    /** Get current download status */
    getStatus: () =>
      ipcRenderer.invoke('sample-pack:get-status') as Promise<
        import('../shared/types/sample-pack.types').SamplePackProgress
      >,
    /** Start downloading a sample pack */
    startDownload: (packId: string) =>
      ipcRenderer.invoke('sample-pack:start-download', packId) as Promise<{
        success: boolean;
        error?: string;
        samplesImported?: number;
      }>,
    /** Cancel ongoing download */
    cancelDownload: () =>
      ipcRenderer.invoke('sample-pack:cancel-download') as Promise<{
        success: boolean;
        error?: string;
      }>,
    /** Subscribe to progress updates */
    onProgress: (callback: (progress: import('../shared/types/sample-pack.types').SamplePackProgress) => void) => {
      const handler = (_: unknown, progress: import('../shared/types/sample-pack.types').SamplePackProgress) => callback(progress);
      ipcRenderer.on('sample-pack:progress', handler);
      return () => ipcRenderer.removeListener('sample-pack:progress', handler);
    }
  },

  // Versioned pack downloads (drums, instruments) — see PackDownloadService
  pack: {
    getAvailable: () =>
      ipcRenderer.invoke('pack:get-available') as Promise<
        ReadonlyArray<import('../shared/constants/sample-packs').PackConfig>
      >,
    isCurrent: (packId: string) =>
      ipcRenderer.invoke('pack:is-current', packId) as Promise<boolean>,
    getInstalledVersion: (packId: string) =>
      ipcRenderer.invoke('pack:get-installed-version', packId) as Promise<string | null>,
    getSampleRoot: (packId: string) =>
      ipcRenderer.invoke('pack:get-sample-root', packId) as Promise<string | null>,
    getStatus: (packId: string) =>
      ipcRenderer.invoke('pack:get-status', packId) as Promise<
        import('../main/services/pack-download-service').PackProgress
      >,
    startDownload: (packId: string, variant?: 'small' | 'large') =>
      ipcRenderer.invoke('pack:start-download', packId, variant) as Promise<{
        success: boolean;
        error?: string;
      }>,
    getInstalledInfo: (packId: string) =>
      ipcRenderer.invoke('pack:get-installed-info', packId) as Promise<
        import('../main/services/pack-download-service').InstalledPackInfo | null
      >,
    cancelDownload: (packId: string) =>
      ipcRenderer.invoke('pack:cancel-download', packId) as Promise<{
        success: boolean;
        error?: string;
      }>,
    /** Subscribe to progress events for a specific pack (filters by packId). */
    onProgress: (
      packId: string,
      callback: (progress: import('../main/services/pack-download-service').PackProgress) => void
    ) => {
      const handler = (_: unknown, progress: import('../main/services/pack-download-service').PackProgress) => {
        if (progress.packId === packId) callback(progress);
      };
      ipcRenderer.on('pack:progress', handler);
      return () => ipcRenderer.removeListener('pack:progress', handler);
    },
  },

  // Generic invoke for IPC calls not yet added to specific APIs
  invoke: (channel: string, ...args: any[]) => ipcRenderer.invoke(channel, ...args),

  // Plugin Management — list, enable, disable, remove, refresh, install external plugins
  pluginManager: {
    list: () => ipcRenderer.invoke('plugin:list'),
    get: (pluginId: string) => ipcRenderer.invoke('plugin:get', pluginId),
    setEnabled: (pluginId: string, enabled: boolean) => ipcRenderer.invoke('plugin:setEnabled', pluginId, enabled),
    reorder: (orderedIds: string[]) => ipcRenderer.invoke('plugin:reorder', orderedIds),
    remove: (pluginId: string) => ipcRenderer.invoke('plugin:remove', pluginId),
    refresh: () => ipcRenderer.invoke('plugin:refresh'),
    openFolder: () => ipcRenderer.invoke('plugin:openFolder'),
    install: (repoUrl: string) => ipcRenderer.invoke('plugin:install', repoUrl),
    installMissing: (deps: Array<{ pluginId: string; displayName: string; version: string; sourceUrl: string | null; generatorType: string }>) =>
      ipcRenderer.invoke('plugin:installMissing', deps),
    relaunchApp: (): Promise<{ success: boolean; message?: string }> =>
      ipcRenderer.invoke('plugin:relaunchApp'),
  },

  // Plugin Host Bridge — IPC proxy for PluginHost calls from renderer
  pluginHost: {
    /** Invoke a PluginHost method and return the result */
    invoke: (pluginId: string, method: string, args: unknown[], activeSceneId?: string | null, undoStep?: string) =>
      ipcRenderer.invoke('pluginHost:invoke', pluginId, method, args, activeSceneId, ...stepArg(undoStep)),
    /** Cut off a request to the AI service that the panel no longer waits for. */
    stopGeneration: (pluginId: string, generationId: string) => ipcRenderer.invoke('pluginHost:stopGeneration', pluginId, generationId),
    /** Subscribe to plugin host events (trackStateChange, etc.) */
    subscribe: (pluginId: string, eventName: string, callback: (...args: unknown[]) => void) => {
      const channel = `pluginHost:event:${pluginId}:${eventName}`;
      const handler = (_: unknown, ...eventArgs: unknown[]) => callback(...eventArgs);
      ipcRenderer.on(channel, handler);
      // Tell main process to start sending events
      ipcRenderer.invoke('pluginHost:subscribe', pluginId, eventName).catch(
        (err: unknown) => console.warn('[PluginHost] subscribe failed:', eventName, err)
      );
      return () => {
        ipcRenderer.removeListener(channel, handler);
        ipcRenderer.invoke('pluginHost:unsubscribe', pluginId, eventName).catch(() => {});
      };
    },
  },
});

// Expose Music Engine API
contextBridge.exposeInMainWorld('musicEngine', {
  // Database operations
  backupDatabase: () => ipcRenderer.invoke('music-engine:backup-database'),
  restoreDatabase: (backupPath: string) => ipcRenderer.invoke('music-engine:restore-database', backupPath),
  getDatabaseStats: () => ipcRenderer.invoke('music-engine:get-database-stats'),

  // Harmonic Rules Engine
  transposeChord: (chord: string, semitones: number, preferFlats?: boolean) =>
    ipcRenderer.invoke('music-engine:transpose-chord', chord, semitones, preferFlats),
  analyzeProgression: (chords: string[], key: string) =>
    ipcRenderer.invoke('music-engine:analyze-progression', chords, key),
  detectKey: (chords: string[]) =>
    ipcRenderer.invoke('music-engine:detect-key', chords),
  getDiatonicChords: (key: string) =>
    ipcRenderer.invoke('music-engine:get-diatonic-chords', key),
  suggestSubstitutions: (chord: string, key: string) =>
    ipcRenderer.invoke('music-engine:suggest-substitutions', chord, key),
  generateProgression: (key: string, length?: number, style?: 'pop' | 'jazz' | 'blues') =>
    ipcRenderer.invoke('music-engine:generate-progression', key, length, style),
  validateVoiceLeading: (chords: string[]) =>
    ipcRenderer.invoke('music-engine:validate-voice-leading', chords),
  harmonizeMelodyNote: (note: string, key: string) =>
    ipcRenderer.invoke('music-engine:harmonize-melody-note', note, key),
  getScaleNotes: (root: string, scaleType?: string) =>
    ipcRenderer.invoke('music-engine:get-scale-notes', root, scaleType),
} as MusicEngineAPI);

// Type definitions for TypeScript
/** The local arrangement editor's bridge (S-061). Every call replies `{ ok, data } | { ok: false, error }`. */
export interface ArrangementEditorAPI {
  /** S-372: `expectedProjectId` — the project the window shows; another one bound in main → PROJECT_MISMATCH (retryable). */
  getView: (expectedProjectId?: string) => Promise<ArrangementIpcReply<ArrangementViewState>>;
  /** S-217: the engine's real arrangement position (the playhead's resync read). */
  getPosition: () => Promise<ArrangementIpcReply<ArrangementPlayheadSample | null>>;
  applyOps: (arrangementId: string, ops: Op[], label: string) => Promise<ArrangementIpcReply<ArrangementEditResult>>;
  undo: (arrangementId: string) => Promise<ArrangementIpcReply<ArrangementEditResult>>;
  /** S-199 "Undo these N": revert the batch another device made (the latest, or `seq`). */
  undoRemote: (arrangementId: string, seq?: number) => Promise<ArrangementIpcReply<ArrangementEditResult>>;
  redo: (arrangementId: string) => Promise<ArrangementIpcReply<ArrangementEditResult>>;
  /** S-372: seeds the arrangement only for `expectedProjectId` (the project the window shows). */
  enterMode: (expectedProjectId?: string) => Promise<ArrangementIpcReply<ArrangementViewState>>;
  leaveMode: () => Promise<ArrangementIpcReply<ArrangementViewState>>;
  /** S-176: 'pending' = queued behind the arrangement's prep (it starts by itself). */
  play: (fromSeconds?: number) => Promise<ArrangementIpcReply<true | 'pending'>>;
  stop: (returnToStart?: boolean) => Promise<ArrangementIpcReply<true>>;
  seek: (seconds: number) => Promise<ArrangementIpcReply<true>>;
  setLoop: (instanceId: string | null) => Promise<ArrangementIpcReply<true>>;
  /** S-178: the ruler loop (beats) — stored per arrangement, applied live; the view comes back. */
  setLoopRange: (loop: { startBeat: number; endBeat: number; enabled: boolean }) => Promise<ArrangementIpcReply<ArrangementViewState>>;
  setLevelStreaming: (enabled: boolean) => Promise<ArrangementIpcReply<true>>;
  acknowledgeNewLayer: (trackId: string) => Promise<ArrangementIpcReply<true>>;
  renderStale: () => Promise<ArrangementIpcReply<{ started: boolean; stale: number; renders?: number; deferred?: 'playing' }>>;
  /** S-270 / S-321: Match scene levels — `matchOn` overall (default) or kick (dry run with `apply: false`). */
  normalizeKickLevels: (req: KickLevelsRequest) => Promise<ArrangementIpcReply<KickLevelsOutcome>>;
  assignTakes: (req: AssignTakesRequest) => Promise<ArrangementIpcReply<AssignTakesOutcome>>;
  setSceneGain: (sceneId: string, gainDb: number | null) => Promise<ArrangementIpcReply<true>>;
  setSceneGainsBypassed: (bypassed: boolean) => Promise<ArrangementIpcReply<true>>;
  /** S-101: the lanes' waveforms (keys the renderer holds come back as `same`). */
  getPeaks: (req?: ArrangementPeaksRequest) => Promise<ArrangementIpcReply<ArrangementPeaksReply>>;
  /** S-062 Export dialog shell (the export runs via the arrangement_export tool). */
  exportContext: () => Promise<ArrangementIpcReply<ArrangementExportContext>>;
  /** S-133: run arrangement_export from the Export dialog (the user's click is the approval). */
  export: (params: Record<string, unknown>) => Promise<{ success: boolean; message?: string; error?: string; changes?: Record<string, unknown> }>;
  exportCancel: (jobId?: string) => Promise<{ success: boolean; message?: string; error?: string; changes?: Record<string, unknown> }>;
  /** The transitions between the scenes, for the song file. */
  transitions?: SceneTransitions;
  /** The song on the music site: `publishing` on Web, `publish` on Desktop. */
  publishing?: SongPublishing;
  publish?: SongPublishBridge;
  /** The session clipboard (S-097), shared with the agent tools across the project's arrangements. */
  clipboardGet: () => Promise<ArrangementIpcReply<ArrangementClipboard | null>>;
  clipboardSet: (clipboard: ArrangementClipboard | null) => Promise<ArrangementIpcReply<true>>;
  on(channel: 'arrangement:clipboard-changed', callback: (payload: ArrangementClipboardChangedEvent) => void): () => void;
  chooseExportFolder: (current?: string) => Promise<ArrangementIpcReply<string | null>>;
  on(channel: 'arrangement:doc-changed', callback: (payload: ArrangementDocChangedEvent) => void): () => void;
  on(channel: 'arrangement:mode-changed', callback: (payload: ArrangementModeChangedEvent) => void): () => void;
  on(channel: 'arrangement:playback-event', callback: (payload: ArrangementPlaybackEventPayload) => void): () => void;
  on(channel: 'arrangement:stems-status', callback: (payload: ArrangementStemsStatusEvent) => void): () => void;
  on(channel: 'engine:arrangementLevels', callback: (payload: ArrangementLevelsEvent) => void): () => void;
  on(channel: 'engine:arrangementStateChanged', callback: (payload: ArrangementEngineStateEvent) => void): () => void;
  on(channel: 'arrangement:prep-progress', callback: (payload: ArrangementPrepProgressEvent) => void): () => void;
  on(
    channel: 'engine:arrangementEnded' | 'engine:arrangementBuildProgress' | 'engine:playbackOwnerChanged',
    callback: (payload: Record<string, unknown>) => void
  ): () => void;
}

/** S-484: what Settings → Diagnostics shows. */
export interface DiagnosticsUiState {
  mode: 'off' | 'normal' | 'verbose';
  verboseUntil: number | null;
  folder: string;
  coreRunning: boolean;
  hasLogs: boolean;
}

/** S-921 (D-726): loop-a's playing and queued scenes (main: services/scene-queue-state.ts SceneQueueSnapshot). */
export interface SceneQueueSnapshotWire {
  deckId: 'loop-a';
  playing: boolean;
  activeSceneId: string | null;
  playingSceneId: string | null;
  queuedSceneId: string | null;
}

export interface ElectronAPI {
  store: {
    get: (key: string) => Promise<any>;
    set: (key: string, value: any) => Promise<void>;
    delete: (key: string) => Promise<void>;
    clear: () => Promise<void>;
  };
  tools: {
    /** The window reads the answer through `runTool`. */
    execute: (method: string, params?: any, requestId?: string) => Promise<import('../shared/types/tool-run').ToolRun>;
    list: () => Promise<{ success: boolean; tools?: any[]; error?: string }>;
  };
  arrangement: ArrangementEditorAPI;
  mcp: {
    setProvider: (provider: string) => Promise<{ success: boolean; provider: string }>;
    execute: (method: string, params?: any, requestId?: string) => Promise<{ success: boolean; result?: any; error?: string }>;
    getTools: () => Promise<{ success: boolean; tools?: any[]; error?: string }>;
    getToolMismatches: () => Promise<any>;
    getToolValidationReport: () => Promise<any>;
    exportToolMappings: () => Promise<any>;
    updateApiKey: (apiKey: string | undefined) => Promise<any>;
    onStatusChange: (callback: (status: any) => void) => void;
    onError: (callback: (error: any) => void) => void;
  };
  auth: {
    clerkLogin: () => Promise<{ success: boolean; token?: string; error?: string; code?: string }>;
    clerkCancelLogin: () => Promise<{ success: boolean; error?: string }>;
    copyPendingAuthUrl: () => Promise<{ success: boolean; error?: string }>;
    clerkLogout: () => Promise<{ success: boolean; error?: string }>;
    getToken: () => Promise<{ success: boolean; token: string | null }>;
    hasToken: () => Promise<{ success: boolean; hasToken: boolean }>;
    isTokenExpired: () => Promise<{ expired: boolean }>;
    onLateCallback: (callback: (info: { reason: string }) => void) => () => void;
  };
  gateway: {
    geminiChatCompletion: (request: any) => Promise<any>;
    getUser: () => Promise<any>;
    getUsage: () => Promise<any>;
    onTokenLimitExceeded: (callback: (usageInfo: any) => void) => () => void;
    onAuthExpired: (callback: () => void) => () => void;
  };
  window: {
    minimize: () => Promise<void>;
    maximize: () => Promise<void>;
    close: () => Promise<void>;
  };
  /** The File menu asks for the export of the song for the player. */
  fileMenu: { onExportSong: (callback: () => void) => () => void };
  /** The Edit menu (S-099): its commands, and the standard editing fallback. */
  editMenu: {
    onCommand: (callback: (command: string) => void) => () => void;
    native: (command: string) => Promise<boolean>;
  };
  /** S-390: the visible command layer's bridge to main's CommandGateway (see renderer/commands/gateway-client.ts). */
  uiCommands: {
    postCatalogue: (post: UiCataloguePost) => Promise<unknown>;
    onRequest: (callback: (request: UiRequest) => void) => () => void;
    reply: (reply: UiReply) => Promise<unknown>;
  };
  system: {
    getHomeDir: () => Promise<string>;
    getTransportState: () => Promise<any>;
  };
  audio: {
    testTone: (options?: { frequency?: number; level?: number }) => Promise<{
      success: boolean;
      trackId?: string;
      frequency?: number;
      level?: number;
      message?: string;
      error?: string;
      /** S-333: the engine's refusal code (RENDER_IN_PROGRESS, ENGINE_BUSY_*). */
      errorCode?: string;
    }>;
    exportScene: (params: { sceneId: string; defaultFilename?: string }) => Promise<{
      success: boolean;
      filePath?: string;
      /** The file is there; something about it needs saying. */
      warning?: string;
      canceled?: boolean;
      error?: string;
    }>;
  };
  audioEngine: {
    getStatus: () => Promise<{
      status: 'checking' | 'running' | 'stopped' | 'error' | 'starting';
      pid?: number;
      port?: number;
      version?: string;
      error?: string;
    }>;
  };
  engine: {
    onTransportStateChanged: (callback: (data: { property: string; value: unknown; position?: number }) => void) => () => void;
    onTrackStateChanged: (callback: (data: { trackId: string; property: string; value: unknown }) => void) => () => void;
    onDeckStateChanged: (callback: (data: { deckId: string; property: string; value: unknown }) => void) => () => void;
    onPerformanceDeckStateChanged: (
      callback: (data: { property: string; value?: unknown; sceneId?: string; filePath?: string; deck?: unknown }) => void,
    ) => () => void;
    onPlaybackStalled: (callback: (data: { deckId: string; reason: string }) => void) => () => void;
    onDeckBoundary: (callback: (data: { deckId: string; loopCount: number; boundaryTime: number; nextBoundaryTime: number; loopBars: number; bpm: number; boundaryAudioSamplePosition?: number; boundaryHostTimeNs?: number }) => void) => () => void;
    onAllDecksStopped: (callback: () => void) => () => void;
    onSceneActivated: (callback: (data: { sceneId: string }) => void) => () => void;
    onProjectLoaded: (callback: (data: { filePath: string; project: unknown; tracks: unknown[]; decks: unknown }) => void) => () => void;
    onProjectReset: (callback: () => void) => () => void;
    onTrackAssignedToDeck: (callback: (data: { trackId: string; deckId: string }) => void) => () => void;
    onGraphReady: (callback: (data: { graphReady: boolean }) => void) => () => void;
    onSystemDefaultDeviceChanged: (callback: (data: { deviceName: string; isCurrent: boolean }) => void) => () => void;
    onAudioDevicesChanged: (callback: (data: { devices: Array<{ id: string; name: string; isDefault: boolean; isEnabled: boolean }> }) => void) => () => void;
    removeAllListeners: () => void;
  };
  toast: {
    show: (options: {
      type?: 'success' | 'error' | 'warning' | 'info';
      title: string;
      message?: string;
      duration?: number;
    }) => Promise<void>;
    onShow: (callback: (options: { type?: string; title: string; message?: string; duration?: number }) => void) => () => void;
  };
  pluginScan: {
    onProgress: (callback: (view: { active: boolean; title: string; message: string; cancellable: boolean }) => void) => () => void;
    cancel: () => Promise<{ cancelled: boolean }>;
  };
  versionUpdate: {
    onUpdateAvailable: (callback: (payload: { currentVersion: string; latestVersion: string; downloadUrl: string; releaseNotesUrl?: string }) => void) => () => void;
    dismissVersion: (version: string) => Promise<void>;
  };
  shell: {
    openExternal: (url: string) => Promise<void>;
  };
  appPaths: {
    getPaths: () => Promise<AppPathGroup[]>;
    reveal: (targetPath: string) => Promise<RevealPathResult>;
    clearAbletonExports: () => Promise<ClearExportsResult>;
  };
  connection: {
    status: () => Promise<any>;
    reconnect: (service: 'mcp' | 'api') => Promise<void>;
    syncProject: () => Promise<void>;
    onStatusChange: (callback: (status: any) => void) => (() => void);
    onError: (callback: (error: any) => void) => (() => void);
    removeListeners: () => void;
  };
  scanner: {
    onScanComplete: (callback: (data: any) => void) => (() => void);
    onStructureViolation?: (callback: (data: {
      issues: string[];
      topLevelTracks: string[];
      nestedFolders: string[];
      blocked: boolean;
      message: string;
    }) => void) => (() => void);
    onStructureValid?: (callback: () => void) => (() => void);
    removeListeners: () => void;
  };
  projectBinding: {
    getCurrentProject: () => Promise<{
      success: boolean;
      project?: {
        id: string;
        name: string;
        tempo: number;
        timeSignature: string;
        path: string;
        guid: string;
        tracks: any[];
        lastSyncAt: string;
        // Migration 005: Multi-scene support
        scenes?: any[];
        active_scene_id?: string | null;
        // Migration 016: Target scene for right deck
        target_scene_id?: string | null;
        // Migration 009: Audio tracks support
        audioTracks?: any[];
      };
      message?: string;
      error?: string;
    }>;
    getTracks: () => Promise<{ success: boolean; tracks?: any[]; error?: string }>;
    saveTempo: (tempo: number, projectId?: string, revision?: string, undoStep?: string) => Promise<{ success: boolean; error?: string; errorCode?: string; bpmLocked?: boolean }>;
    // Migration 005: Multi-scene support
    createScene: (name: string, color?: string) => Promise<any>;
    // Migration 073: Transition-as-scene
    createTransitionScene: (
      fromSceneId: string,
      toSceneId: string,
      barLength: number
    ) => Promise<{
      success: boolean;
      error?: string;
      partial?: boolean;
      scene?: {
        id: string;
        engineSceneId: string;
        name: string;
        displayName: string | null;
        sceneType: 'transition';
        transitionFromSceneId: string;
        transitionToSceneId: string;
        barLength: number;
        key: string;
      };
    }>;
    deleteScene: (sceneId: string) => Promise<{ success: boolean; newActiveSceneId?: string | null; error?: string }>;
    duplicateScene: (sourceSceneId: string) => Promise<{
      success: boolean;
      dbScene?: { id: string; name: string; displayName: string | null; position: number };
      engineSceneId?: string | null;
      tracksCopied?: number;
      sampleTracksCopied?: number;
      audioTracksCopied?: number;
      error?: string;
    }>;
    freezeScene: (sceneId: string, unfreeze?: boolean, operationId?: string) => Promise<{
      success: boolean;
      done?: string[];
      skipped?: string[];
      failed?: string[];
      /** S-040: the typed refusal per failed track (e.g. 'duplicate_sampler'). */
      refusals?: Array<{ label: string; code: string; engineTrackId: string | null }>;
      error?: string;
    }>;
    getSceneFreezeStates: () => Promise<{
      success: boolean;
      states?: Record<string, { frozen: number; freezable: number }>;
      error?: string;
    }>;
    anchorMixPlan: (params: {
      targetPeakDb: number;
      anchorTrackId?: string;
    }) => Promise<AnchorMixPlanResponse>;
    anchorMixApply: (params: {
      targetPeakDb: number;
      anchorTrackId?: string;
    }) => Promise<AnchorMixApplyResponse>;
    onFreezeAutoUnfrozen: (
      callback: (payload: { trackId: string; trackName: string; editLabel: string }) => void
    ) => () => void;
    onFreezePlaybackStopped: (
      callback: (payload: {
        operation: 'freeze' | 'unfreeze';
        label: string;
        decks: string[];
      }) => void
    ) => () => void;
    onFreezeTrackChanged: (callback: (payload: { trackId: string; frozen: boolean }) => void) => () => void;
    /** S-255 (D-104): the freeze-operation busy state (Play blocked while busy). */
    getFreezeOperation: () => Promise<FreezeOperationSnapshot>;
    beginFreezeOperation: (params: { label: string; total: number }) => Promise<{ success: boolean; operationId?: string }>;
    endFreezeOperation: (operationId: string) => Promise<{ success: boolean }>;
    onFreezeOperation: (callback: (snapshot: FreezeOperationSnapshot) => void) => () => void;
    switchActiveScene: (sceneId: string, playbackOwner?: number) => Promise<boolean>;
    saveSceneChordProgression: (params: {
      sceneId?: string;
      chordProgression: {
        key: { tonic: string; mode: string };
        chords: Array<{ root: string; quality: string; position: number }>;
        barsPerChord?: number;
        locked?: boolean;
        seed?: number;
      };
      /** A contract description's genre, written in the same step as its key and chords. */
      genre?: string | null;
      /** The undo step of the page action this save belongs to. */
      undoStep?: string;
    }) => Promise<{ success: boolean; error?: string; unchanged?: boolean }>;
    // Migration 016: Target scene for right deck
    saveTargetScene: (targetSceneId: string | null) => Promise<{ success: boolean; error?: string }>;
    // Migration 024: Scene generation status tracking
    updateSceneGenerationStatus: (
      sceneId: string,
      status: 'in_progress' | 'success' | 'failed' | null,
      error?: string | null
    ) => Promise<{ success: boolean; error?: string }>;
    // Migration 037: Save scene genre
    saveSceneGenre: (sceneId: string, genre: string | null, undoStep?: string) => Promise<{ success: boolean; error?: string; unchanged?: boolean }>;
    // Migration 043: Save scene contract prompt
    saveSceneContractPrompt: (sceneId: string, prompt: string | null, undoStep?: string) => Promise<{ success: boolean; error?: string }>;
    // Migration 038: Save extraction audit values
    saveSceneExtractionAudit: (
      sceneId: string,
      extracted: {
        key: string | null;
        progression: string | null;
        bpm: string | null;
        genre: string | null;
      },
      undoStep?: string
    ) => Promise<{ success: boolean; error?: string }>;
  };
  // Deck clip assignment operations (Migration 022: "Everything is Clips" architecture)
  deckAssignment: {
    getActive: (deckId: 'loop-a' | 'loop-b') => Promise<{
      success: boolean;
      assignment: {
        id: string;
        projectId: string;
        deckId: string;
        sourceSceneId: string;
        engineFolderId: string | null;
        status: 'queued' | 'loaded' | 'unloaded';
        loadedAt: string | null;
        createdAt: string;
      } | null;
      error?: string;
    }>;
    getAllActive: () => Promise<{
      success: boolean;
      assignments: Array<{
        id: string;
        projectId: string;
        deckId: string;
        sourceSceneId: string;
        engineFolderId: string | null;
        status: 'queued' | 'loaded' | 'unloaded';
        loadedAt: string | null;
        createdAt: string;
      }>;
      error?: string;
    }>;
    markLoaded: (assignmentId: string, engineFolderId: string) => Promise<{
      success: boolean;
      assignment?: {
        id: string;
        projectId: string;
        deckId: string;
        sourceSceneId: string;
        engineFolderId: string | null;
        status: 'queued' | 'loaded' | 'unloaded';
        loadedAt: string | null;
        createdAt: string;
      };
      error?: string;
    }>;
    loadSceneToDeck: (deckId: 'loop-a', sceneId: string) => Promise<{
      success: boolean;
      assignment?: {
        id: string;
        projectId: string;
        deckId: string;
        sourceSceneId: string;
        engineFolderId: string | null;
        status: 'queued' | 'loaded' | 'unloaded';
        loadedAt: string | null;
        createdAt: string;
      };
      engineAssigned?: boolean;
      clonedSceneId?: string;
      engineError?: string;
      error?: string;
    }>;
  };
  getLogPath: () => Promise<string>;
  openLogFolder: () => Promise<void>;
  bridge: {
    checkInstalled: () => Promise<{ installed: boolean; version: string | null; error?: string }>;
    install: (customPath?: string) => Promise<{ success: boolean; message: string; installedPath?: string; error?: string }>;
    uninstall: () => Promise<{ success: boolean; message: string; error?: string }>;
    openScriptsFolder: () => Promise<{ success: boolean; error?: string }>;
    getInstructions: () => Promise<string>;
  };
  surge: {
    checkStatus: () => void;
    install: () => void;
    onStatusUpdate: (callback: (status: any) => void) => (() => void);
    onInstallProgress: (callback: (data: { message: string }) => void) => (() => void);
    removeListeners: () => void;
  };
  loopProject: {
    selectPresetByCategory: (category: string) => Promise<{
      success: boolean;
      presetPath: string | null;
      presetName?: string;
      presetCategory?: string;
      presetState?: string;
      error?: string;
    }>;
    shuffleTracktionPreset: (category: string, currentPresetName?: string) => Promise<{
      success: boolean;
      presetName?: string;
      presetCategory?: string;
      presetState?: string;
      error?: string;
    }>;
    updateSceneDisplayName: (sceneId: string, displayName: string | null, undoStep?: string) => Promise<{
      success: boolean;
      error?: string;
    }>;
  };
  audioTexture: {
    generate: (request: {
      bpm: number;
      key: string;
      chords: string[];
      description: string;
      bar_count?: number;
      time_sig?: string;
      negative_prompt?: string;
      sceneId?: string;  // Scene ID for organized file naming
    }) => Promise<{
      success: boolean;
      rawFilePath?: string;
      processedFilePath?: string;
      fileName?: string;
      error?: string;
      audio_usage_info?: {
        tier: string;
        tier_display_name: string;
        daily_used: number;
        daily_limit: number;
        daily_remaining: number;
        monthly_used: number;
        monthly_limit: number;
        monthly_remaining: number;
      };
    }>;
    getStoragePath: () => Promise<{
      success: boolean;
      path?: string;
      isProjectRelative?: boolean;
      error?: string;
    }>;
  };
  // Contract prompt - AI-powered musical parameter extraction
  contractPrompt: {
    generate: (params: {
      prompt: string;
      bars?: 2 | 4 | 8 | 16;
      sceneId?: string;
      barsAuthority?: 'prompt' | 'caller';
      meterAuthority?: 'prompt' | 'caller';
      timeSignature?: string;
      shuffle?: boolean;
      rerollKey?: boolean;
    }) => Promise<{
      success: boolean;
      error?: string;
      /** Why the AI service refused, when it did; `error` holds the words. */
      refused?: import('../shared/types/ai-refusal.types').AiRefusal;
      usedDefaults?: boolean;
      parameters?: {
        bpm: number;
        key: { tonic: string; mode: string };
        style: string;
        genre: string | null;
        progression?: string[];
        extracted?: {
          key: string | null;
          progression: string | null;
          bpm: string | null;
          genre: string | null;
        };
      };
      chords?: string[];
      genre?: string | null;
      effectiveBars?: 2 | 4 | 8 | 16;
      effectiveTimeSignature?: string;
    }>;
  };
  // Bulk add operations (generate full arrangement in one operation)
  bulkAdd: {
    onProgress: (callback: (progress: {
      phase: 'planning' | 'creating' | 'complete' | 'error';
      currentTrack: number;
      totalTracks: number;
      currentTrackDescription: string;
      message: string;
      sceneId: string;
    }) => void) => () => void;
    onTracksPlanned: (callback: (event: {
      plans: Array<{ role: string; description: string; priority: number }>;
      sceneId: string;
    }) => void) => () => void;
    onTrackUpdate: (callback: (event: {
      planIndex: number;
      status: 'creating' | 'completed' | 'failed';
      trackData?: {
        trackId: string;
        trackGuid: string;
        trackName: string;
        role: string;
        prompt: string;
        dbTrackId?: string;
      };
      error?: string;
      sceneId: string;
    }) => void) => () => void;
  };
  // Track mute/solo/volume/pan/output operations (works for both synth and audio tracks)
  // deckContext is optional - when provided, mute/solo is gated by PlaybackRuleEngine
  trackControl: {
    setMute: (params: { trackId: string; muted: boolean; deckContext?: 'loop-a' | 'loop-b' }) => Promise<{ success: boolean; error?: string; blocked?: boolean; reason?: string }>;
    setSolo: (params: { trackId: string; solo: boolean; deckContext?: 'loop-a' | 'loop-b' }) => Promise<{ success: boolean; error?: string; blocked?: boolean; reason?: string }>;
    setVolume: (params: { trackId: string; volume: number; undoStep?: string }) => Promise<{ success: boolean; error?: string }>;
    setPan: (params: { trackId: string; pan: number; undoStep?: string }) => Promise<{ success: boolean; error?: string }>;
  };
  audioDevice: {
    list: () => Promise<{
      devices: Array<{
        id: string;
        name: string;
        isDefault: boolean;
        isEnabled: boolean;
      }>;
      error?: string;
    }>;
    setBufferSize: (samples: number) => Promise<{
      success: boolean;
      samples?: number;
      restartRequired?: boolean;
      error?: string;
    }>;
    // Phase 8.3 — platform-owned input device + latency offset.
    listInputs: () => Promise<{
      devices: Array<{
        deviceId: string;
        label: string;
        isDefault: boolean;
        channelCount: number;
      }>;
      error?: string;
    }>;
    getCurrentInput: () => Promise<{
      deviceId: string | null;
      label: string | null;
      error?: string;
    }>;
    setInput: (deviceId: string) => Promise<{
      success: boolean;
      error?: string;
    }>;
    onInputDeviceChanged: (callback: (deviceId: string) => void) => (() => void);
    getRecordingLatencyOffset: () => Promise<{
      samples: number;
      /** Measured with an older engine that placed recordings late on this system, or with another input or output. */
      measureAgain?: 'oldEngine' | 'otherDevices';
      error?: string;
    }>;
    setRecordingLatencyOffset: (samples: number) => Promise<{
      success: boolean;
      error?: string;
    }>;
    // Phase 8.8 — input gain + level meter + auto-set.
    setInputGain: (db: number) => Promise<{
      success: boolean;
      db?: number;
      error?: string;
    }>;
    getInputGain: () => Promise<{
      db: number;
      error?: string;
    }>;
    getInputLevel: () => Promise<{
      peakDb: number;
      peakLinear: number;
      clipped: boolean;
      active: boolean;
      error?: string;
    }>;
    clearInputClipIndicator: () => Promise<{
      success: boolean;
      error?: string;
    }>;
    autoSetInputGain: (
      opts?: { captureMs?: number; targetDb?: number; noiseFloorDb?: number }
    ) => Promise<{
      db: number;
      measuredPeakDb?: number;
      adjusted: boolean;
      reason?: string;
      error?: string;
    }>;
    startInputMonitoring: (deviceId: string) => Promise<{
      success: boolean;
      error?: string;
    }>;
    stopInputMonitoring: () => Promise<{
      success: boolean;
      error?: string;
    }>;
  };
  // Master monitor - global MONITOR-ONLY output FX chain (room correction /
  // headphone virtualization). Structurally excluded from every render path.
  masterMonitor: {
    /** `retryable: true` = the probe failed; `available` is unknown, not false. */
    getStatus: () => Promise<{
      available: boolean;
      fxCount: number;
      latencySamples: number;
      error?: string;
      retryable?: boolean;
    }>;
    listFx: () => Promise<{
      available: boolean;
      fx: MasterMonitorFxEntry[];
      error?: string;
      retryable?: boolean;
    }>;
    getLevels: () => Promise<{
      leftDb: number;
      rightDb: number;
      active: boolean;
    }>;
    loadFx: (
      pluginId: string,
      index?: number
    ) => Promise<{ success: boolean; index?: number; error?: string }>;
    removeFx: (index: number) => Promise<{ success: boolean; error?: string }>;
    moveFx: (
      fromIndex: number,
      toIndex: number
    ) => Promise<{ success: boolean; error?: string }>;
    setFxEnabled: (
      index: number,
      enabled: boolean
    ) => Promise<{ success: boolean; error?: string }>;
    showFxEditor: (index: number) => Promise<{ success: boolean; error?: string }>;
    captureState: () => Promise<{ success: boolean; error?: string }>;
    applyPersisted: () => Promise<{
      restored: number;
      missing: string[];
      available: boolean;
      stateUnapplied?: string[];
      unconfirmed?: string[];
      alreadyPopulated?: boolean;
      error?: string;
    }>;
    /** The engine's chain changed (engine event `masterMonitorChanged`). */
    onChanged: (callback: (data: { op?: string }) => void) => () => void;
    syncChannels: () => Promise<{ success: boolean; error?: string }>;
    /** `notReady`: the computer's plug-ins are still being scanned. */
    listAvailableFx: () => Promise<{ fx: InstrumentDescriptor[]; notReady?: boolean; error?: string }>;
    rescanAvailableFx: () => Promise<{ fx: InstrumentDescriptor[]; error?: string }>;
  };
  // Audio routing - multi-mode output routing (Solo/Audience/Stream)
  audioRouting: {
    getDeviceCapabilities: (deviceId: string) => Promise<{
      success: boolean;
      data?: import('../shared/types/audio-routing.types').AudioDeviceCapabilities;
      error?: string;
    }>;
    applyConfig: (config: import('../shared/types/audio-routing.types').AudioRoutingConfig) => Promise<{
      success: boolean;
      error?: string;
      cause?: string;
    }>;
    getConfig: () => Promise<{
      success: boolean;
      data?: import('../shared/types/audio-routing.types').AudioRoutingConfig;
      error?: string;
    }>;
    probeMicLatency: () => Promise<{
      samples: number;
      /** The measured delay in words. */
      message?: string;
      error?: string;
    }>;
    useSystemDefault: () => Promise<{
      success: boolean;
      switched?: boolean;
      deviceName?: string;
      error?: string;
    }>;
  };
  // Audio track database operations (Migration 009)
  audioTrack: {
    getByProject: () => Promise<{
      success: boolean;
      audioTracks: Array<{
        id: string;
        projectId: string;
        sceneId: string | null;
        displayName: string;
        description: string | null;
        color: string | null;
        muted: boolean;
        soloed: boolean; // Migration 015: Audio track solo persistence
        volume: number | null;
        rawFilePath: string | null;
        processedFilePath: string | null;
      }>;
      error?: string;
    }>;
    // Load audio tracks from database to the legacy engine
    loadToEngine: (sceneId?: string) => Promise<{
      success: boolean;
      tracksLoaded: number;
      totalTracks?: number;
      error?: string;
      errors?: string[];
    }>;
  };
  /** S-550 (A5): "Open a copy in the new engine…". */
  convertCopy: {
    dryRun: (projectId: string) => Promise<ConvertCopyUiAnswer>;
    make: (projectId: string) => Promise<ConvertCopyUiAnswer>;
    cancel: () => Promise<{ ok: boolean }>;
  };
  /** The Video tab: the film of the open song, its clips, and where the ready files will stand. */
  songVisuals: {
    read: () => Promise<SongVisualsReply>;
    /** Opens the file chooser. Null when nothing was chosen. */
    chooseFilm: () => Promise<SongVisualsReply<string | null>>;
    /** Makes the film ready and gives every scene of the song its stretch of it; with a scene, that scene alone gets it. */
    takeFilm: (source: string, sceneId?: string) => Promise<SongVisualsReply>;
    /** Lays the song's film along the song again. */
    layAlong: () => Promise<SongVisualsReply>;
    /** The still of a scene's clip, as an address an image can show. */
    still: (sceneId: string) => Promise<SongVisualsReply<string | null>>;
    /** Asks the address whether the song's picture files are there and may be shown by the music site. */
    checkAddress: () => Promise<SongVisualsReply<SongVisualsAddressCheck>>;
    /** One whole frame of a ready film at a time, as an address an image can show. */
    frame: (film: string, atMs: number) => Promise<SongVisualsReply<string | null>>;
    change: (change: SongVisualsChange) => Promise<SongVisualsReply>;
    forget: () => Promise<SongVisualsReply>;
    stop: () => Promise<SongVisualsReply<boolean>>;
    revealFolder: () => Promise<SongVisualsReply<string>>;
    onProgress: (callback: (progress: SongVisualsProgress) => void) => () => void;
    /** Where a dropped file is on this computer, '' when it is not a file of the disk. */
    pathOfFile: (file: File) => string;
  };
  /** S-484: Settings → Diagnostics. */
  diagnostics: {
    getState: () => Promise<DiagnosticsUiState>;
    setMode: (mode: 'off' | 'normal' | 'verbose') => Promise<{ ok: boolean; state: DiagnosticsUiState; error?: string }>;
    saveBundle: (opts: { includeNames: boolean }) => Promise<{
      ok: boolean;
      cancelled?: boolean;
      path?: string;
      fileCount?: number;
      omitted?: number;
      error?: string;
    }>;
  };
  logging: {
    getPath: () => Promise<string>;
    getDirectory: () => Promise<string>;
    openFolder: () => Promise<void>;
    isEnabled: () => Promise<boolean>;
    enable: () => Promise<{ success: boolean }>;
    disable: () => Promise<{ success: boolean }>;
    clear: () => Promise<{ success: boolean }>;
    tag: (tag: string, ...args: any[]) => void;
  };
  // Engine state (event-driven state sync)
  engineState: {
    getState: () => Promise<{
      success: boolean;
      state?: import('../main/services/engine-state-manager').EngineState;
      error?: string;
    }>;
    refreshState: () => Promise<{
      success: boolean;
      state?: import('../main/services/engine-state-manager').EngineState;
      error?: string;
    }>;
    onStateChanged: (callback: (state: import('../main/services/engine-state-manager').EngineState) => void) => () => void;
    onTrackStateChanged: (callback: (data: {
      trackId: string;
      property: 'muted' | 'solo' | 'volume' | 'pan';
      value: boolean | number;
      track: import('../main/services/engine-state-manager').EngineTrackState;
    }) => void) => () => void;
    onDeckStateChanged: (callback: (data: {
      deckId: string;
      property: 'playing' | 'muted' | 'bpm';
      value: boolean | number;
      deck: import('../main/services/engine-state-manager').EngineDeckState;
    }) => void) => () => void;
    onPerformanceDeckStateChanged: (callback: (data: {
      property: 'playing' | 'queuedLoop' | 'outputChannels';
      value?: unknown;
      sceneId?: string;
      filePath?: string;
      deck?: import('../main/services/engine-state-manager').EngineDeckState;
    }) => void) => () => void;
    onPlaybackStalled: (callback: (data: { deckId: string; reason: string }) => void) => () => void;
    onProjectLoaded: (callback: (state: import('../main/services/engine-state-manager').EngineState) => void) => () => void;
    onGraphReady: (callback: (data: { graphReady: boolean }) => void) => () => void;
    onProjectLoadingState: (callback: (data: { loading: boolean; saving?: true; here?: true; progress?: { doneBytes: number; totalBytes: number } }) => void) => () => void;
  };
  setup: {
    linuxSurgeSetup?: boolean;
    platform?: NodeJS.Platform;
    openSoundSettings?: () => Promise<{ opened: boolean; via?: string; error?: string }>;
    toolPortStatus?: () => Promise<import('../shared/types/tool-port').ToolPortStatus>;
    /** Where the MCP discovery file is written, as shown to the user. */
    mcpDiscoveryFileHint?: string;
    checkSurgeXt: () => Promise<{ installed: boolean; loadable?: boolean; path?: string; format?: string; error?: string }>;
    /** #613: check for Surge XT again and refill the synth track pool (the pool notice's Rescan). */
    rescanSurgeXt: () => Promise<{ success: boolean; installed?: boolean; loadable?: boolean; ready?: boolean; pool?: { size: number; target: number; gaveUp: boolean; waitingForPluginScan: boolean; lastLoadError: string | null }; error?: string }>;
    checkLuaSocket: () => Promise<{
      installed: boolean;
      version?: string | null;
      architecture?: string | null;
      path?: string;
      socketCoreExists?: boolean;
      installedFiles?: string[];
      error?: string;
    }>;
    checkPresets: () => Promise<{
      installed: boolean;
      version?: string | null;
      path?: string;
      lastInstallDate?: string | null;
      error?: string;
    }>;
    onPresetsStatusChanged: (callback: () => void) => (() => void);
    checkLuaScripts: () => Promise<{
      scriptsPath: string;
      scripts: Record<string, { exists: boolean; path: string }>;
      allPresent: boolean;
      missingScripts: string[];
      error?: string;
    }>;
    checkSasRackLoaded: () => Promise<{
      loaded: boolean;
      error?: string;
    }>;
    checkStemModel: () => Promise<StemModelStatus>;
    installStemModel: () => Promise<StemModelInstallResult>;
    cancelStemModelInstall: () => Promise<boolean>;
    checkAudioTool: () => Promise<{
      installed: boolean;
      version?: string | null;
      path?: string | null;
      architecture?: string | null;
      error?: string;
    }>;
    installAudioTool: () => Promise<{
      success: boolean;
      error?: string;
    }>;
    reinstallAudioTool: () => Promise<{
      success: boolean;
      error?: string;
    }>;
    // Audio Engine management
    checkAudioEngine: () => Promise<{
      status: 'checking' | 'running' | 'stopped' | 'error' | 'starting';
      pid?: number;
      port?: number;
      version?: string;
      error?: string;
    }>;
    startAudioEngine: () => Promise<{
      status: 'checking' | 'running' | 'stopped' | 'error' | 'starting';
      pid?: number;
      port?: number;
      error?: string;
    }>;
    stopAudioEngine: () => Promise<{ success: boolean; error?: string }>;
    restartAudioEngine: () => Promise<{
      status: 'checking' | 'running' | 'stopped' | 'error' | 'starting';
      pid?: number;
      port?: number;
      error?: string;
    }>;
    installBundledDeps: () => Promise<{
      success: boolean;
      results: {
        luasocket: { success: boolean; error: string };
        bridge: { success: boolean; error: string };
        presets: { success: boolean; error: string };
        audioTool: { success: boolean; error: string };
      };
    }>;
  };
  analytics: {
    wizardStarted: () => Promise<{ success: boolean }>;
    wizardCompleted: () => Promise<{ success: boolean }>;
    wizardStep: (step: string) => Promise<{ success: boolean }>;
    signupGateShown: (variant?: 'signup' | 'reauth') => Promise<{ success: boolean }>;
    signupBrowserAbandoned: () => Promise<{ success: boolean }>;
  };
  binding: {
    getState: () => Promise<any>;
    launchProject: () => Promise<any>;
    listProjects: () => Promise<any>;
    onLibraryChanged?: (callback: () => void) => () => void;
    openProject: (projectId: string) => Promise<any>;
    removeProject: (projectId: string) => Promise<any>;
    renameProject?: (projectId: string, newName: string) => Promise<{ success: boolean; projectId?: string; projectName?: string; error?: string }>;
    exportSasplayFile?: () => Promise<{ success: boolean; filePath?: string; error?: string }>;
    // S-483: a core (.sasproject) project is created and opened in one step (kind 'core').
    newProject: (options?: { name?: string }) => Promise<{ success: boolean; error?: string; errorCode?: string; cancelled?: boolean; kind?: 'core'; projectId?: string; projectPath?: string; projectName?: string }>;
    // Export to Ableton (scene/project → WAV + MIDI + scene.json bundle folder)
    exportSceneToAbleton: (projectId: string, sceneId: string) => Promise<{
      success: boolean; outputDir?: string; sceneCount?: number; trackCount?: number; warnings: string[]; error?: string; canceled?: boolean;
    }>;
    exportProjectToAbleton: (projectId: string) => Promise<{
      success: boolean; outputDir?: string; sceneCount?: number; trackCount?: number; warnings: string[]; error?: string; canceled?: boolean;
    }>;
    // Project Document model (migration 067): Save / Save As / Open over .sasproj
    saveProject: (projectId: string, revision?: string) => Promise<{
      success: boolean; filePath?: string; error?: string; engineSaveWarning?: string;
    }>;
    /** Desktop only: the Web saves its own song file. */
    exportProjectFile?: () => Promise<{
      success: boolean; cancelled?: boolean; filePath?: string; warnings?: string[]; errorCode?: string; error?: string;
    }>;
    /** Only where a Save As copies files: Desktop. */
    cancelSaveAs?: () => Promise<{ success: boolean; ended?: boolean; error?: string }>;
    saveProjectAs: (projectId: string, revision?: string) => Promise<{
      success: boolean; projectId?: string; bindingRevision?: string; cancelled?: boolean; filePath?: string; documentPath?: string; error?: string; warnings?: string[]; engineSaveWarning?: string; replaced?: boolean;
    }>;
    emptyCoreProjectTrash: () => Promise<{
      success: boolean; cancelled?: boolean; files?: number; bytes?: number; errorCode?: string; userMessage: string;
    }>;
    restartCorePluginHost: () => Promise<{ success: boolean; errorCode?: string; userMessage: string }>;
    openProjectFile: () => Promise<{
      success: boolean; projectId?: string; projectName?: string;
      outcome?: 'switched' | 'imported';
      error?: string; mayWorkLater?: true; warnings?: string[];
      missingPlugins?: Array<{ pluginId: string; displayName: string; version: string; sourceUrl: string | null; generatorType: string }>;
    }>;
    onSaveProgress: (callback: (data: { active: boolean; projectId?: string; filePath?: string }) => void) => () => void;
  };
  deck: {
    list: () => Promise<{ success: boolean; data?: any; error?: string }>;
    getState: (deckId: string) => Promise<{ success: boolean; data?: any; error?: string }>;
    play: (deckId: string, contentId?: string, contentType?: 'scene', fromPage?: boolean) => Promise<{ success: boolean; error?: string; code?: string; synthTracks?: number }>;
    setActiveScene: (deckId: string, contentId: string, contentType: 'scene', trigger?: IntentTrigger, playbackOwner?: number) => Promise<{ success: boolean; error?: string }>;
    stop: (deckId: string) => Promise<{ success: boolean; error?: string; code?: string; warning?: string }>;
    stopAll: () => Promise<{ success: boolean; error?: string; code?: string; warning?: string }>;
    releaseAudioFocus?: () => Promise<{ success: boolean }>;
    setLoopBars: (deckId: string, bars: number) => Promise<{ success: boolean; error?: string }>;
    getPhase: (deckId: string) => Promise<{ success: boolean; data?: { phase: number; currentBar: number; currentBeat: number; loopCount: number }; error?: string }>;
    /** S-921 (D-726): loop-a's playing scene and its queued scene. */
    getSceneQueue: () => Promise<SceneQueueSnapshotWire>;
    onSceneQueueChanged: (callback: (data: SceneQueueSnapshotWire) => void) => () => void;
    setBPM: (deckId: string, bpm: number) => Promise<{ success: boolean; error?: string }>;
    setGlobalBPM: (bpm: number, undoStep?: string) => Promise<{ success: boolean; error?: string; bpmLocked?: boolean; lockStatus?: { isLocked: boolean; currentBpm: number | null; sceneCount: number; transitionCount: number } }>;
    getBpmLockStatus: () => Promise<{ success: boolean; lockStatus: { isLocked: boolean; currentBpm: number | null; sceneCount: number; transitionCount: number } | null; error?: string }>;
    addTrack: (trackId: string, deckId: string) => Promise<{ success: boolean; error?: string }>;
    setOutputDevice: (deckId: string, deviceId: string) => Promise<{ success: boolean; error?: string }>;
    mute: (deckId: string) => Promise<{ success: boolean; error?: string }>;
    unmute: (deckId: string) => Promise<{ success: boolean; error?: string }>;
    onPhaseUpdate: (callback: (data: { deckId: string; phase: number; currentBar: number; currentBeat: number }) => void) => () => void;
    onLoopBoundary: (callback: (data: { deckId: string; loopCount: number; boundaryTime: number }) => void) => () => void;
  };
  // Clip Launcher (Native the legacy engine Clip Launcher)
  clipLauncher: {
    isEnabled: () => Promise<{ enabled: boolean }>;
    getQuantisation: () => Promise<{ quantisation: string }>;
  };
  synthTrack: {
    loadToEngine: (sceneId?: string) => Promise<{
      success: boolean;
      tracksLoaded: number;
      totalTracks?: number;
      error?: string;
      errors?: string[];
      missingPlugins?: Array<{
        pluginId: string;
        requiresRuntime: boolean;
        trackIds: string[];
        audioTrackIds: string[];
      }>;
    }>;
    invalidateEngineMap: () => Promise<{ success: boolean }>;
    syncBulkTracks: (sceneId: string) => Promise<{
      success: boolean;
      matchedTracks?: number;
      error?: string;
    }>;
    onSynthTracksLoaded: (callback: (data: { sceneId: string; tracksLoaded: number }) => void) => (() => void);
  };
  // Transition operations (Migration 013)
  transition: {
    /**
     * Subscribe to transition render-lock broadcasts (the only surviving
     * member after the Phase 3 legacy-transition teardown). Shared with
     * scene-mastering via the `kind` discriminant.
     */
    onRenderLockEvent: (callback: (data: {
      type: 'transition:render-started' | 'transition:render-progress' | 'transition:render-finished';
      transitionId?: string;
      stage?: string;
      detail?: string;
      success?: boolean;
      error?: string;
      kind?: 'transition' | 'scene-mastering';
    }) => void) => (() => void);
  };
  scene: {
    /** Desktop only: Web compiles them in the page. */
    getGlyphs?: () => Promise<Record<string, CompiledLabGlyph>>;
    getBars: (sceneId: string) => Promise<{
      success: boolean;
      bars?: number;
      error?: string;
    }>;
    setBars: (sceneId: string, bars: 2 | 4 | 8 | 16, undoStep?: string) => Promise<{
      success: boolean;
      bars?: number;
      chordProgressionCleared?: boolean;
      error?: string;
    }>;
    getTimeSignature: (sceneId: string) => Promise<{
      success: boolean;
      timeSignature?: string;
      error?: string;
    }>;
    setTimeSignature: (sceneId: string, timeSignature: string, undoStep?: string) => Promise<{
      success: boolean;
      timeSignature?: string;
      chordProgressionCleared?: boolean;
      error?: string;
      reason?: 'no_project' | 'unsupported_time_signature' | 'has_tracks' | 'not_found';
    }>;
    // S-374
    getLevels: () => Promise<{
      success: boolean;
      supported?: 'unknown' | 'yes' | 'no';
      levels?: Record<string, number>;
      legacy?: Record<string, number>;
      gains?: Record<string, SceneGain>;
      error?: string;
    }>;
    setLevel: (sceneId: string, levelDb: number, undoStep?: string) => Promise<{ success: boolean; levelDb?: number; error?: string }>;
    acquireLevelStream: () => Promise<{ success: boolean }>;
    releaseLevelStream: () => Promise<{ success: boolean }>;
    onLevels: (
      callback: (push: { levels: Record<string, { leftDb: number; rightDb: number; clipped: boolean }> }) => void
    ) => () => void;
    setLoopRange: (
      sceneId: string,
      range: { startBar: number; endBar: number } | null,
    ) => Promise<{
      success: boolean;
      range?: { startBar: number; endBar: number } | null;
      sceneBars?: number;
      error?: string;
      reason?: 'no_project' | 'not_found' | 'invalid_range';
    }>;
    getLoopRanges: (sceneIds: string[]) => Promise<{
      success: boolean;
      ranges?: Record<string, { startBar: number; endBar: number } | null>;
      error?: string;
    }>;
  };

  // Sample Pack download operations
  samplePack: {
    getAvailablePacks: () => Promise<Array<import('../shared/types/sample-pack.types').SamplePackMetadata>>;
    isPackInstalled: (packId: string) => Promise<boolean>;
    checkInstallation: (packId: string) => Promise<import('../shared/types/sample-pack.types').SamplePackInstallCheck>;
    getPackInstallInfo: (packId: string) => Promise<import('../shared/types/sample-pack.types').SamplePackInstallInfo | null>;
    getStatus: () => Promise<import('../shared/types/sample-pack.types').SamplePackProgress>;
    startDownload: (packId: string) => Promise<{ success: boolean; error?: string; samplesImported?: number }>;
    cancelDownload: () => Promise<{ success: boolean; error?: string }>;
    onProgress: (callback: (progress: import('../shared/types/sample-pack.types').SamplePackProgress) => void) => () => void;
  };

  // Versioned pack downloads (drums, instruments)
  pack: {
    getAvailable: () => Promise<ReadonlyArray<import('../shared/constants/sample-packs').PackConfig>>;
    isCurrent: (packId: string) => Promise<boolean>;
    getInstalledVersion: (packId: string) => Promise<string | null>;
    getSampleRoot: (packId: string) => Promise<string | null>;
    getStatus: (packId: string) => Promise<import('../main/services/pack-download-service').PackProgress>;
    startDownload: (
      packId: string,
      variant?: 'small' | 'large'
    ) => Promise<{ success: boolean; error?: string }>;
    getInstalledInfo: (
      packId: string
    ) => Promise<import('../main/services/pack-download-service').InstalledPackInfo | null>;
    cancelDownload: (packId: string) => Promise<{ success: boolean; error?: string }>;
    onProgress: (
      packId: string,
      callback: (progress: import('../main/services/pack-download-service').PackProgress) => void
    ) => () => void;
  };

  // Generic IPC invoke for channels not yet added to specific APIs
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;

  // Plugin Management — list, enable, disable, remove, refresh, install external plugins
  pluginManager: {
    list: () => Promise<import('../main/ipc-plugin-management').PluginInfo[]>;
    get: (pluginId: string) => Promise<import('../main/ipc-plugin-management').PluginInfo | null>;
    setEnabled: (pluginId: string, enabled: boolean) => Promise<{ success: boolean; error?: string }>;
    reorder: (orderedIds: string[]) => Promise<{ success: boolean; error?: string }>;
    remove: (pluginId: string) => Promise<{ success: boolean; error?: string }>;
    refresh: () => Promise<{ success: boolean; count: number; error?: string }>;
    openFolder: () => Promise<void>;
    install: (repoUrl: string) => Promise<{ success: boolean; pluginId?: string; displayName?: string; version?: string; error?: string; requiresRestart: boolean }>;
    installMissing: (deps: Array<{ pluginId: string; displayName: string; version: string; sourceUrl: string | null; generatorType: string }>) =>
      Promise<{ installed: Array<{ pluginId: string; displayName: string }>; failed: Array<{ pluginId: string; error: string }> }>;
    relaunchApp: () => Promise<{ success: boolean; message?: string }>;
  };

  // Plugin Host Bridge — IPC proxy for PluginHost methods from renderer
  pluginHost: {
    invoke: (pluginId: string, method: string, args: unknown[], activeSceneId?: string | null, undoStep?: string) => Promise<unknown>;
    stopGeneration: (pluginId: string, generationId: string) => Promise<boolean>;
    subscribe: (pluginId: string, eventName: string, callback: (...args: unknown[]) => void) => () => void;
  };

  // Chat plugin bridge — renderer ↔ main for the agentic chat panel.
  // sendMessage: forward a user prompt to the main-side AgentLoop and await
  // the final response. onEvent: subscribe to streaming AgentLoopEvents
  // emitted while the loop is running. sendClarificationResponse: ship the
  // user's reply back to a pending `ask_user` tool call so the loop resumes.
  chatPlugin: {
    sendMessage: (message: string) => Promise<{
      text: string;
      events: unknown[];
      iterations: number;
      iterationLimitHit: boolean;
    }>;
    onEvent: (callback: (event: unknown) => void) => () => void;
    sendClarificationResponse: (response: string) => Promise<{ success: boolean }>;
    /** Stop the in-flight agent turn (stop button). No-op when idle. */
    stop: () => Promise<{ success: boolean }>;
    /** Restored-conversation snapshot for restart hydration. */
    getHistory: () => Promise<{ contents: unknown[] }>;
  };

  // User-facing undo/redo (Ctrl-Z + nav button) for major destructive edits.
  undo: {
    undo: () => Promise<UndoResult>;
    redo: () => Promise<UndoResult>;
    canUndo: () => Promise<boolean>;
    canRedo: () => Promise<boolean>;
    /** Why Undo has no step left although there were more; null otherwise. */
    olderStepsGone?: () => Promise<string | null>;
  };

  // Document dirty-state (unsaved-changes indicator + Save-changes prompt).
  document: {
    getDirtyState: () => Promise<{ projectId: string | null; dirty: boolean }>;
    onDirtyChanged: (
      callback: (state: { projectId: string | null; dirty: boolean }) => void,
    ) => () => void;
  };

  // Track reconciliation (engine↔DB ghost-track recovery).
  reconcile: {
    scan: () => Promise<{ success: boolean; report?: TrackSyncReport; error?: string }>;
    surface: (
      engineId: string,
    ) => Promise<{
      success: boolean;
      surfaced?: boolean;
      reason?: string;
      trackId?: string;
      sceneId?: string;
      name?: string;
      error?: string;
    }>;
    getAutoHeal: () => Promise<{ enabled: boolean }>;
    setAutoHeal: (enabled: boolean) => Promise<{ success: boolean; enabled: boolean }>;
    onAutoHealed: (
      callback: (data: {
        count: number;
        tracks: Array<{ engineId: string; name: string; sceneName: string | null }>;
      }) => void,
    ) => () => void;
  };
}

/** Result of an undo/redo, returned to the renderer to drive the right refresh. */
export interface UndoResult {
  ok: boolean;
  label?: string;
  op?: 'track.remove' | 'track.clear' | 'scene.delete' | 'midi.generate';
  affectedIds?: { trackId?: string; sceneId?: string; name?: string };
  canUndo: boolean;
  canRedo: boolean;
  error?: string;
  /** Why the older steps are gone, when the history was cut. */
  notice?: string;
}

declare global {
  interface Window {
    electronAPI: ElectronAPI;
    __E2E_TEST_MODE__: boolean;
  }
}
