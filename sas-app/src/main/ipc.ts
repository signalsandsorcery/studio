import { ipcMain, BrowserWindow } from 'electron';
import { ConnectionManager } from './connection-manager';
import { store } from './config-store';
import { onSharedEngineEvent } from '../audio-engine/engine-client';
import { hearCopyNotice } from './services/save-as-copy';
import type { InputEngine } from './services/chosen-input';
import { registerWindowHandlers } from './ipc-handlers/window';
import { registerEditMenuHandlers } from './app-menu';
import { registerAuthGatewayHandlers } from './ipc-handlers/auth-gateway';
import { registerSceneHandlers } from './ipc-handlers/scene';
import { registerUiCommandHandlers } from './ipc-handlers/ui-commands';
import { registerTrackHandlers } from './ipc-handlers/track';
import { registerAudioDeviceHandlers } from './ipc-handlers/audio-device';
import { registerClipLauncherHandlers } from './ipc-handlers/clip-launcher';
import { registerDeckHandlers } from './ipc-handlers/deck';
import { registerToolsMcpHandlers } from './ipc-handlers/tools-mcp';
import { registerArrangementHandlers } from './ipc-handlers/arrangement';
import { registerConnectionHandlers } from './ipc-handlers/connection';
import { registerLoopProjectHandlers } from './ipc-handlers/loop-project';
import { registerAudioTextureHandlers } from './ipc-handlers/audio-texture';
import { registerSystemMiscHandlers } from './ipc-handlers/system-misc';
import { registerAudioRoutingHandlers } from './ipc-handlers/audio-routing';
import { registerMasterMonitorHandlers } from './ipc-handlers/master-monitor';
import { registerReconcileHandlers } from './ipc-handlers/reconcile';
import { registerProjectLifecycleHandlers } from './ipc-handlers/project-lifecycle';
import { registerAbletonExportHandlers } from './ipc-handlers/ableton-export';
import { registerAppPathsHandlers } from './ipc-handlers/app-paths';
import { registerUndoHandlers } from './ipc-handlers/undo';
import { setUndoEngineApplier, pruneExpiredUndo } from './services/undo-service';
import { undoEngineApplier } from './services/undo-engine-applier';
import {
  registerTrackIdMapping,
  registerSampleTrackIdMapping,
  clearTrackIdMappings,
  clearSampleTrackIdMappings,
  clearAllTrackIdMappings,
  clearSingleTrackIdMapping,
  clearSingleSampleTrackIdMapping,
  getDbUuidForEngineTrackId,
  hasTrackIdMapping,
  registerTrackIdMappingIfNeeded,
  dumpTrackIdMappings,
} from './ipc-handlers/track-id-cache';
import { getPlaybackRuleEngine } from './services/playback-rule-engine';
import { type DeckId } from '../shared/types/deck.types';

// Track if event forwarding has been set up (prevent duplicate subscriptions)
let eventForwardingActive = false;


/**
 * Subscribe to EngineClient events and forward them to the renderer.
 * This enables event-driven UI updates instead of polling.
 *
 * Uses onSharedEngineEvent() which persists across reconnections.
 *
 * Events forwarded:
 * - engine:transportStateChanged - transport play/stop/position/BPM changes
 * - engine:trackStateChanged - track mute/solo/volume/pan changes
 * - engine:deckStateChanged - deck play/stop/mute changes
 * - engine:deckBoundary - deck loop boundary crossed
 * - engine:sceneActivated - scene activation changes
 * - engine:projectLoaded - project loaded with tracks
 */
function setupEngineEventForwarding(mainWindow: BrowserWindow): void {
  if (eventForwardingActive) {
    console.log('[IPC] Engine event forwarding already active, skipping');
    return;
  }

  // Use global event listener that persists across engine reconnections
  onSharedEngineEvent((event) => {
    // The device (or its rate) changed: re-query the engine's rate, so stems, the
    // arrangement plan and previews follow it (the sync readers keep the last known
    // rate until the fresh one lands).
    if (event.eventName === 'audioDevicesChanged') {
      void import('./services/engine-sample-rate').then((m) => m.invalidateEngineSampleRateCache()).catch(() => undefined);
    }
    // S-496 (ADR 0006 D32 as built): sas-core says `identityUnavailable` once, right after its first request (the launch
    // handshake), before the core project session listens: recorded engine-wide (no cloud push while it lasts).
    if (event.eventName === 'projectNotice' && event.params?.kind === 'identityUnavailable') {
      void import('./services/core-project-state').then((m) => m.noteIdentityUnavailable(event.params)).catch(() => undefined);
    }
    // S-651: the core's scene loop range changes (a set from any client, a refit at a length change or an open, a
    // prune) become the app's scene:loop-range-changed, the one place it is emitted on a core project.
    if (event.eventName === 'sceneLoopRangeChanged') {
      void import('./services/core-scene-loops').then((m) => m.relayCoreSceneLoopEvent(event.params)).catch(() => undefined);
    }
    // S-533: the core's plugin host state (up, restarting, down with a reason) becomes the app's plugin-host:changed
    // and the project header's line (services/core-plugin-host.ts).
    if (event.eventName === 'pluginHostChanged') {
      void import('./services/core-plugin-host').then((m) => m.relayCorePluginHostEvent(event.params)).catch(() => undefined);
    }
    // S-563: the core's engine notices (an audio output refused, memory, recording recovery, ...) may arrive before the
    // core project session listens: held for it (it tells each once).
    const noticeKind: unknown = event.params?.kind;
    if (event.eventName === 'projectNotice' && hearCopyNotice(event.params)) return;
    if ((event.eventName === 'recording.chunkFinalized' && (event.params?.interrupted || event.params?.lostFrames)) || (event.eventName === 'projectNotice' && noticeKind === 'takeEndedEmpty')) {
      void Promise.all([import('./services/recording-cut-notice'), import('./toast-helper'), import('./services/core-recording-store')])
        .then(([r, t, s]) => {
          for (const notice of [r.recordingCutNotice(event), r.recordingGapNotice(event, s.passesOf)]) if (notice) t.showToast(notice);
        })
        .catch(() => undefined);
    }
    if (event.eventName === 'projectNotice' && noticeKind === 'deviceLost') {
      void import('./services/output-loss-follow').then((m) => m.outputLossFollow().onLost(event.params?.reason)).catch(() => undefined);
    }
    if (event.eventName === 'projectNotice' && event.params && typeof noticeKind === 'string') {
      const notice = { ...event.params, kind: noticeKind };
      void Promise.all([import('./services/core-playback-notices'), import('./services/core-project-state')])
        .then(([p, s]) => {
          if (p.isEngineNotice(notice)) s.holdForwardedEngineNotice(notice);
        })
        .catch(() => undefined);
    }
    // Forward all engine events to renderer
    if (mainWindow && !mainWindow.isDestroyed()) {
      const channel = `engine:${event.eventName}`;

      // Skip trackStateChanged events - EngineStateManager handles these with proper track objects
      // This prevents duplicate events and ensures the renderer gets the full track state
      if (event.eventName === 'trackStateChanged') {
        // EngineStateManager handles this event with proper track object and ID translation
        return;
      }

      // Skip the ~15 Hz panelBusLevels meter stream — panels receive it
      // per-plugin (filtered) through the pluginHost:subscribe relay; a
      // blanket engine:panelBusLevels broadcast would just be renderer spam.
      if (event.eventName === 'panelBusLevels') {
        return;
      }
      // S-374: likewise the scene cards' meter stream — scene-level-stream relays it as `scene:levels`
      // with DB scene ids; the raw engine ids would be spam the renderer can't use.
      if (event.eventName === 'sceneLevels') {
        return;
      }

      // The window follows the system's default output. After a device was taken away in the middle of a song it must not.
      if (event.eventName === 'systemDefaultDeviceChanged') {
        const follow = (): void => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, event.params); };
        void import('./services/output-loss-follow').then((m) => m.outputLossFollow().onDefaultChanged(follow)).catch(follow);
        return;
      }

      mainWindow.webContents.send(channel, event.params);
    }
  });

  // S-496 (re-read N5): a new engine instance (a sas-core respawn) decides its registry again: forget the previous
  // instance's identityUnavailable. Each open's identity block (`noRegistry`) still blocks pushes on its own.
  // Lazy and optional: test doubles of the engine module may not provide the hook.
  void import('../audio-engine/engine-client')
    .then((m) => {
      if (typeof m.onSharedEngineConnected !== 'function') return;
      m.onSharedEngineConnected(() => {
        void import('./services/core-project-state').then((s) => s.setCoreIdentityUnavailable(null)).catch(() => undefined);
      });
      // Every new engine is told the chosen audio input, also the one that is already there.
      const restore = async (engine: InputEngine): Promise<void> => (await import('./services/chosen-input')).restoreChosenInput(engine);
      m.onSharedEngineConnected(restore);
      const running = m.isSharedEngineConnected?.() ? m.peekSharedEngine() : null;
      if (running) void restore(running);
    })
    .catch(() => undefined);

  eventForwardingActive = true;
  console.log('[IPC] Engine event forwarding active');
}

// Track-ID resolution + the deprecated engine↔db ID cache + transition engine-track
// teardown now live in ipc-handlers/track-id-cache.ts (imported at the top of this
// file). Re-exported here so external consumers keep importing them from './ipc'.
export {
  registerTrackIdMapping,
  registerSampleTrackIdMapping,
  clearTrackIdMappings,
  clearSampleTrackIdMappings,
  clearAllTrackIdMappings,
  clearSingleTrackIdMapping,
  clearSingleSampleTrackIdMapping,
  getDbUuidForEngineTrackId,
  hasTrackIdMapping,
  registerTrackIdMappingIfNeeded,
  dumpTrackIdMappings,
};


export function setupIPC(mainWindow: BrowserWindow, connectionManager: ConnectionManager) {
  console.log('[IPC] Starting IPC handler setup...');
  console.log('[IPC] Parameters received:');
  console.log('[IPC]   - mainWindow:', !!mainWindow);
  console.log('[IPC]   - connectionManager:', !!connectionManager);
  console.log('[IPC]   - store available:', !!store);


  // Subscribe to EngineClient events and forward to renderer
  // This enables event-driven UI updates instead of polling
  setupEngineEventForwarding(mainWindow);

  // Wire up playback stall watchdog to forward events to renderer
  {
    const ruleEngine = getPlaybackRuleEngine();
    ruleEngine.setOnPlaybackStalled((deckId: DeckId, reason: string): void => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        console.log(`[IPC] Forwarding playbackStalled event: deck=${deckId}, reason=${reason}`);
        mainWindow.webContents.send('engine:playbackStalled', { deckId, reason });
      }
    });
  }

  // Auto-start engine health monitor polling for watchdog and load guard support
  {
    import('./services/engine-health-monitor').then(({ getEngineHealthMonitor }) => {
      const monitor = getEngineHealthMonitor();
      monitor.startPolling();
      console.log('[IPC] Engine health monitor auto-started');
    }).catch(() => {
      // Module not available — non-critical
    });
  }

  // Store management - skip if already registered by main/index.ts
  // The store handlers are now registered earlier in index.ts to ensure they're always available
  console.log('[IPC] Store handlers already registered in index.ts, skipping...');

  // Settings / system / misc handlers
  registerSystemMiscHandlers(mainWindow);

  // ========================================================================
  // Tool Registry + MCP handlers
  // ========================================================================
  registerToolsMcpHandlers();

  // Local arrangement editor (S-061)
  registerArrangementHandlers();

  // Clerk auth + gateway API handlers
  registerAuthGatewayHandlers();

  // Window controls
  registerWindowHandlers(mainWindow);
  // The Edit menu's native fallback (S-099)
  registerEditMenuHandlers();

  // Connection management
  registerConnectionHandlers(connectionManager);

  // Loop project state persistence handlers
  registerLoopProjectHandlers();

  // Audio texture generation + storage-path handlers
  registerAudioTextureHandlers();

  // ==========================================
  // Track Mute/Solo + FX Handlers
  // ==========================================
  registerTrackHandlers();

  // ==========================================
  // Audio Device Handlers
  // ==========================================
  registerAudioDeviceHandlers(mainWindow);

  // ==========================================
  // Audio Routing (Multi-Mode Output Routing)
  // ==========================================
  registerAudioRoutingHandlers();
  registerMasterMonitorHandlers();

  // ==========================================
  // Track Reconciliation (engine↔DB ghost-track recovery + auto-heal driver)
  // ==========================================
  registerReconcileHandlers(mainWindow);

  // ==========================================
  // Deck Operations (Multi-Deck Support)
  // ==========================================
  registerDeckHandlers();

  // ============================================
  // Clip Launcher IPC Handlers (Native the legacy engine Clip Launcher)
  // ============================================
  registerClipLauncherHandlers(mainWindow, connectionManager);

  // Project lifecycle handlers: strict binding state machine (binding:*) +
  // project export/import/save/open (project:*).
  registerProjectLifecycleHandlers(mainWindow);

  // Export to Ableton: scene/project → WAV + MIDI + scene.json bundle that the
  // sas-ableton-extension materializes as a Session-view scene (ableton:*).
  // No destination picker — bundles go to the extension's handoff folder.
  registerAbletonExportHandlers();

  // Read-only "File Locations" surface for Settings: where Ableton exports,
  // sample packs, SurgeXT presets, user samples, and app data live, plus a
  // "clear Ableton exports" + open-in-Finder (app:getPaths/revealPath/ableton:clearExports).
  registerAppPathsHandlers();

  // User-facing undo/redo (Ctrl-Z + nav button) for major destructive edits
  // — delete track / delete scene (undo:undo/redo/canUndo/canRedo/list). Wires the
  // surgical engine applier (single-track re-clip; structural undeletes are
  // rebuilt renderer-side) and drops expired undo entries on boot.
  registerUndoHandlers();
  setUndoEngineApplier(undoEngineApplier);
  try {
    pruneExpiredUndo();
  } catch (err) {
    console.warn('[IPC] pruneExpiredUndo on boot failed (non-fatal):', err);
  }


  // ============================================================
  // Scene bars (Migration 059) — per-scene loop length in bars.
  // Allowed values {2, 4, 8} enforced by SQLite trigger; UI-locked
  // when tracks already exist in the scene (changing bars after
  // generation would invalidate chord progressions and audio).
  // ============================================================

  // Scene config handlers (bars + render config)
  registerSceneHandlers();
  // S-390: the visible command layer's IPC (catalogue post + correlated replies to the CommandGateway).
  registerUiCommandHandlers();



  console.log('[IPC] ✅ All IPC handlers successfully registered');
  console.log('[IPC] Total handlers registered:', Object.keys((ipcMain as any)._events || {}).filter(k => !k.startsWith('ELECTRON')).length);
}
