import './packaged-smoke-bootstrap';
import { StartupFailureBoundary } from './services/startup-failure-boundary';
import { storeBeforeQuit } from './services/store-before-quit';
import { outliveBrokenOutput } from './broken-output';
import { app, BrowserWindow, ipcMain, shell, dialog, nativeImage, powerMonitor } from 'electron';
import path from 'path';
import * as dns from 'dns';
import * as os from 'os';
import { setupIPC } from './ipc';
import { localRendererRecovery, rendererLaunchPolicy, makeRestartRequest, recordingCloseGuard, routeWindowClose, shouldReuseExistingWindow } from './window-lifecycle-policy';
import { hideWindowOnClose } from './window-hide-on-close';
import { sessionEnd } from './session-end';
import { registerSetupHandlers } from './setup-handlers';
import { ConnectionManager } from './connection-manager';
import { installPresetsAndNotify } from './services/presets-status-events';
import { store, initializeSettingsStore } from './config-store';
export { store } from './config-store';
import * as dotenv from 'dotenv';
import { CrashLogger } from './crash-logger';
import { refuseStart } from './appimage-sandbox-guard';
import { startupFailureWords } from './startup-failure-words';
import { surgeManager } from './surge-manager';
import { logger } from '../utils/logger';
import { initializeLogging, getLogPath, getLogsDirectory, isLoggingEnabled } from './logger';
import { registerLogFileHandlers } from './ipc-handlers/log-file';
import { getDiagnosticsService, setEngineDiagnostics } from './services/diagnostics/diagnostics-service';
import { installAppDiagLog } from './services/diagnostics/diag-log';
import { installDiagnosticsIpc } from './ipc-handlers/diagnostics';
import { installConvertCopyIpc } from './ipc-handlers/convert-copy';
import { installSongVisualsIpc } from './ipc-handlers/song-visuals';
import { DISCOVERY_DIR_ARG, getConsistentUserDataPath, getRuntimeDir, rendererLogPathUnder } from '../shared/paths';
import { trackInstallIfFirstRun, trackSessionStart, trackCrash, trackRendererCrash, trackSessionEnd, trackPresetInstallSuccess, trackPresetInstallFailed, trackAudioToolInstallSuccess, trackAudioToolInstallFailed } from './services/analytics';
import { registerAllTools } from './tools/register-all-tools';
import { registerPluginHostHandlers } from './ipc-plugin-host';
import { registerPluginManagementHandlers } from './ipc-plugin-management';
import { registerCliInstallIpc } from './ipc-cli-install';
import { registerChatPluginIpc } from './ipc-chat-plugin';
import { setApprovalPresence } from './services/approval-gate';
import { windowApprovalPresence } from './services/approval-presence';
import { registerPluginScheme } from './services/plugin-protocol';
import type { ProcRow } from './services/engine-process-cleanup';
import { installIpcProjectWriteGate } from './services/project-write-gate';
import { userIntentHandler } from './services/user-intent';
import { requestSingleInstanceLockAfterPathOverrides } from './startup-single-instance';
import { userDataDisagreement } from './user-data-agreement';
import { isServerMode, serverModeRequested } from './server-mode';
import { APP_DISPLAY_NAME } from '../shared/constants/app-display-name';
import { stayOnPage } from './stay-on-page';

// S-242 (10-04): installed before ANY handler registers — a project-writing IPC handler waits out an in-flight
// project open / create / bind (bounded), so no write lands in a half-switched state.
installIpcProjectWriteGate(ipcMain);

// ============================================================================
// DNS RESULT ORDER (Windows) - MUST run before any fetch()
//
// Node's fetch (undici) connects to the FIRST address dns.lookup returns and
// has no cross-family fallback once TCP connects. sas-gateway.fly.dev
// publishes both AAAA and A records, and on Windows consumer networks the
// IPv6 path is not reliably end-to-end (observed: TCP connects, TLS handshake
// dies ~6.4s → every LLM call fails with `fetch failed`/ECONNRESET while
// IPv4 answers in <300ms). Prefer IPv4 so main-process fetches take the path
// that works. Renderer traffic (Chromium) does its own happy-eyeballs and is
// unaffected; darwin/linux keep Node's default (verbatim) order.
// ============================================================================
if (process.platform === 'win32') {
  dns.setDefaultResultOrder('ipv4first');
}

// ============================================================================
// MODULE EXECUTION GUARD - Detect if this module runs twice
// ============================================================================
const MODULE_ID = `main-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
console.log(`[MODULE_LOAD] Module ID: ${MODULE_ID}, PID=${process.pid}`);

// Check if we've already initialized in this process
const globalKey = '__SAS_MAIN_INITIALIZED__';
if ((global as any)[globalKey]) {
  console.log(`[MODULE_LOAD] ERROR: Main module already loaded! Previous ID: ${(global as any)[globalKey]}, Current ID: ${MODULE_ID}`);
  console.log(`[MODULE_LOAD] Stack trace:`, new Error().stack);
} else {
  (global as any)[globalKey] = MODULE_ID;
  console.log(`[MODULE_LOAD] First load, setting global marker`);
}

// Load environment variables (before the path overrides below, so a .env ELECTRON_USER_DATA_PATH still applies)
dotenv.config();

// ============================================================================
// SINGLE INSTANCE CHECK - MUST BE FIRST!
// This must run before any other initialization to prevent duplicate processes.
// S-940: the lock lives in userData, so the env-driven path overrides (ELECTRON_USER_DATA_PATH, the TEST ISOLATION
// support for E2E tests and lab runs) are applied BEFORE the lock is requested; otherwise a lab run takes the lock in
// the real Signals & Sorcery userData folder. Without the env var nothing is overridden (production unchanged).
// ============================================================================
console.log(`[SINGLE_INSTANCE_CHECK] PID=${process.pid} Requesting lock...`);
const gotTheLock = requestSingleInstanceLockAfterPathOverrides(app, process.env);
console.log(`[SINGLE_INSTANCE_CHECK] PID=${process.pid} gotTheLock=${gotTheLock}`);

if (!gotTheLock) {
  // Another instance is already running - quit immediately
  console.log(`[SINGLE_INSTANCE_CHECK] PID=${process.pid} Another instance is already running. Exiting.`);
  app.quit();
  // Use process.exit to ensure we stop immediately and don't run any more code
  process.exit(0);
}

console.log(`[SINGLE_INSTANCE_CHECK] PID=${process.pid} Got the lock, proceeding with initialization`);

// Initialize crash logger first
const crashLogger = CrashLogger.getInstance();
crashLogger.log('info', 'Application starting...', {
  argv: process.argv,
  cwd: process.cwd(),
  nodeVersion: process.version,
  electronVersion: process.versions.electron,
  platform: process.platform
});

// Initialize electron store
initializeSettingsStore();

// Initialize logging system after store is ready
initializeLogging();

// #590: Linux only, a userData the engine's recording store does not follow (a relative XDG_CONFIG_HOME) is logged.
const userDataWarning = userDataDisagreement(app.getPath('userData'), app.getPath('home'), process.platform, process.env);
if (userDataWarning) logger.warn(`[USER_DATA] ${userDataWarning}`, 'Main');

// Keep a global reference of the window object
let mainWindow: BrowserWindow | null = null;
let connectionManager: ConnectionManager | null = null;

// True once a real quit is underway (set in 'before-quit'). On macOS the window
// 'close' handler hides the window instead of destroying it UNLESS we are truly
// quitting — see the close handler + 'activate' handler below.
let isQuitting = false;
let holdRecordingClose: () => boolean = () => false;
let reserveQuit: (() => (() => void) | undefined) | undefined;
let startupRecovery: ReturnType<typeof localRendererRecovery> | undefined;

/** Shutdown, restart or sign-out: what Quit would save, saved without a question. */
const systemEnd = sessionEnd(async () => {
  (await import('./services/unsaved-changes-prompt')).endUnsavedQuestion();
  if (isCleaningUp) return;
  await storeBeforeQuit(ipcMain, mainWindow?.webContents);
  const { getCurrentCoreProject } = await import('./services/core-project-state');
  if (getCurrentCoreProject()) {
    const { saveCoreProject } = await import('./services/core-project-session');
    const saved = await saveCoreProject();
    if (!saved.success) throw new Error(saved.error);
  } else {
    const { flushPendingProjectSave } = await import('./services/debounced-project-save');
    await flushPendingProjectSave();
  }
}, (message, error) => console.warn(message, error));
let engineDidNotStart = false;
const startupBoundary = new StartupFailureBoundary(
  // A packaged app has no terminal: without words it would only close again. A development run ends at once.
  code => {
    if (!app.isPackaged) { app.exit(code); return; }
    void refuseStart(startupFailureWords(engineDidNotStart, crashLogger.getLogsDirectory())).catch(() => app.exit(code));
  },
  error => console.error('[Main] Fatal startup failure:', error),
);


/**
 * Get the connection manager instance.
 * Used by other modules that need to trigger reconnection (e.g., after an engine restart).
 */
export function getConnectionManager(): ConnectionManager | null {
  return connectionManager;
}

// Set up crash handlers
outliveBrokenOutput();
process.on('uncaughtException', (error) => {
  crashLogger.logCrash('Uncaught Exception', error);
  logger.error('Uncaught Exception', error, 'Main');
  trackCrash('uncaught_exception'); // Anonymous crash analytics
  
  // Don't show dialog for EPIPE errors or "write after end" errors - these are handled by the MCP manager
  const isEPIPE = error.message && error.message.includes('EPIPE');
  const isWriteAfterEnd = error.message && error.message.includes('write after end');
  
  if (!isEPIPE && !isWriteAfterEnd) {
    // Log the error but don't show dialog or quit
    logger.warn('Non-fatal error logged, continuing execution', 'Main');
    // Only show dialog for truly critical errors
    if (error.message && error.message.includes('CRITICAL')) {
      dialog.showErrorBox(
        'Critical Error',
        `A critical error occurred:\n\n${error.message}\n\nCheck logs at: ${crashLogger.getLogsDirectory()}`
      );
      // Only quit for critical errors
      setTimeout(() => {
        app.quit();
      }, 1000);
    }
  } else {
    // For EPIPE or write after end errors, just log and continue - the MCP manager will handle reconnection
    logger.info(`Stream error caught (${isEPIPE ? 'EPIPE' : 'write after end'}), MCP manager will handle reconnection`, 'Main');
  }
});

process.on('unhandledRejection', (reason, _promise) => {
  const error = reason instanceof Error ? reason : new Error(String(reason));
  crashLogger.logCrash('Unhandled Promise Rejection', error);
  logger.error('Unhandled Promise Rejection', reason as Error, 'Main');
  trackCrash('unhandled_rejection'); // Anonymous crash analytics
});

// Catch synchronous errors in main process
process.on('exit', (code) => {
  crashLogger.log('info', `Process exiting with code: ${code}`);
});

// Catch SIGTERM and SIGINT
process.on('SIGTERM', () => {
  crashLogger.log('warn', 'Received SIGTERM signal');
  app.quit();
});

process.on('SIGINT', () => {
  crashLogger.log('warn', 'Received SIGINT signal');
  app.quit();
});

const { developmentUrl, startTestServer } = rendererLaunchPolicy(app.isPackaged, process.env);
crashLogger.log('info', 'Renderer launch mode', {
  isDev: developmentUrl !== null,
  isPackaged: app.isPackaged,
});

/**
 * Stop all audio when the window is hidden on macOS close. The engine PROCESS
 * stays alive (so reopening is instant and avoids the re-init crash path), but a
 * scene/deck must not keep playing with no window to control it. Fire-and-forget;
 * the engine may already be idle. Mirrors the deck_stop_all tool's stop path.
 */
async function stopAllPlaybackOnHide(): Promise<void> {
  try {
    const { getSharedEngine } = await import('../audio-engine/engine-client');
    const engine = await getSharedEngine();
    await engine.transportStop();               // loop-a transport
    await engine.deckStopAll();                 // loop-a decks
    await engine.performanceDeckStopAndReset(); // loop-b (SimpleLoopPlayer)
  } catch (err) {
    console.warn('[Main] Failed to stop playback on window hide:', err);
  }
}

/**
 * Close every native plugin/FX editor window when the window hides on macOS
 * close (S-046, D-031: Steve chose "Hide, close plugin windows"). Bounded and
 * never throws; an engine that predates plugin.closeAllEditors is a no-op.
 */
async function closePluginEditorsOnHide(): Promise<void> {
  const { closeAllPluginEditorsBounded } = await import('./services/plugin-editor-lifecycle');
  await closeAllPluginEditorsBounded('window-hide');
}

async function createWindow() {
  crashLogger.log('info', 'createWindow() called');

  // Guard against multiple window creation
  const windowGuardKey = '__SAS_WINDOW_CREATING__';
  if ((global as Record<string, unknown>)[windowGuardKey]) {
    console.log('[Main] createWindow() already in progress, skipping duplicate call');
    crashLogger.log('warn', 'createWindow() already in progress, skipping duplicate call');
    return;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    console.log('[Main] Window already exists, skipping createWindow()');
    crashLogger.log('warn', 'Window already exists, skipping createWindow()');
    return;
  }
  (global as Record<string, unknown>)[windowGuardKey] = true;

  // Create the browser window
  crashLogger.log('info', 'Creating BrowserWindow...');

  // Set icon - works in both dev and production
  // In dev: __dirname is dist/main/ (after vite build), so go up 2 levels to project root, then into build/
  // In packaged: icon.icns is in Resources folder
  const iconPath = app.isPackaged
    ? path.join(process.resourcesPath, 'icon.icns')
    : path.join(__dirname, '../../build/icon.icns');

  // Set dock icon on macOS (must be done before creating window)
  if (process.platform === 'darwin' && !isServerMode()) {
    try {
      const icon = nativeImage.createFromPath(iconPath);
      if (!icon.isEmpty()) {
        app.dock?.setIcon(icon); // Electron 45 types app.dock as optional (macOS only)
        crashLogger.log('info', `Dock icon set from: ${iconPath}`);
      } else {
        crashLogger.log('warn', `Icon image is empty: ${iconPath}`);
      }
    } catch (error) {
      crashLogger.log('warn', `Failed to set dock icon: ${error}`);
    }
  }

  mainWindow = new BrowserWindow({
    width: 1525,
    height: 960,
    minWidth: 420, // narrower, buttons are too small to press
    resizable: true,
    center: true,
    show: !isServerMode(),
    icon: iconPath, // For Windows/Linux
    webPreferences: {
      // From dist/main, go up one level to dist, then into preload
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      ...(isServerMode() ? { backgroundThrottling: false } : {}), // its panels work on though nobody sees them
      // Linux: the real discovery folder (getRuntimeDir) for the UI's text; the sandboxed preload reads its argv.
      ...(process.platform === 'linux' ? { additionalArguments: [`${DISCOVERY_DIR_ARG}${getRuntimeDir()}`] } : {}),
    },
    // macOS: keep the native frame with inset traffic lights.
    // Windows/Linux: 'hiddenInset' is silently ignored, which leaves the white
    // native title bar + default menu (File/Edit/...) around the dark UI — go
    // fully frameless instead; TitleBar.tsx provides drag region + min/max/close.
    titleBarStyle: 'hiddenInset',
    frame: process.platform === 'darwin',
    title: APP_DISPLAY_NAME,
    backgroundColor: '#1a1a1a' // Dark background to prevent white flash
  });
  
  const ownedStartupWindow = mainWindow;
  startupBoundary.own(() => { if (!ownedStartupWindow.isDestroyed()) ownedStartupWindow.destroy(); });

  // Show window when ready
  mainWindow.once('ready-to-show', () => {
    // The window starts visible. A delayed first paint must respect a user hide.
    if (startupBoundary.failed || isQuitting || mainWindow !== ownedStartupWindow ||
        ownedStartupWindow.isDestroyed() || !ownedStartupWindow.isVisible() ||
        ownedStartupWindow.isMinimized()) return;
    ownedStartupWindow.focus();

    // Force to front on macOS
    if (process.platform === 'darwin') {
      void app.dock?.show();
      // Comment out aggressive focus stealing which might cause issues
      // app.focus({ steal: true });
    }

    // Don't force always on top as it might cause focus issues
    // mainWindow!.setAlwaysOnTop(true);
    // setTimeout(() => {
    //   mainWindow!.setAlwaysOnTop(false);
    // }, 1000);
  });

  // Register critical store IPC handlers FIRST (outside try/catch)
  // These must always be available for the wizard to function
  // Use a guard to prevent double-registration (can happen in some edge cases)
  const storeHandlersKey = '__SAS_STORE_HANDLERS_REGISTERED__';
  if (!(global as Record<string, unknown>)[storeHandlersKey]) {
    console.log('[Main] Registering critical store IPC handlers...');
    ipcMain.handle('store:get', async (_, key: string) => {
      return store.get(key);
    });
    ipcMain.handle('store:set', userIntentHandler('store:set', async (_, key: string, value: unknown) => {
      store.set(key, value);
    }));
    ipcMain.handle('store:delete', userIntentHandler('store:delete', async (_, key: string) => {
      store.delete(key);
    }));
    ipcMain.handle('store:clear', async () => {
      store.clear();
    });
    (global as Record<string, unknown>)[storeHandlersKey] = true;
    console.log('[Main] Critical store IPC handlers registered');
  } else {
    console.log('[Main] Store IPC handlers already registered, skipping...');
  }

  // Initialize services and setup IPC handlers BEFORE loading the page
  // This prevents "No handler registered" errors

  // CRITICAL: Initialize database FIRST, then create managers, then register handlers
  crashLogger.log('info', 'Starting service initialization...');
  console.log('[Main] Starting service initialization...');

  // D653/D660: do not initialize/migrate the legacy music database, its shadow
  // state, legacy sample relocation or filesystem sync in the Rust candidate.
  // Remaining database-dependent features stay release-blocking parity work.
  console.warn('[RustCandidate] Legacy database bootstrap and migration are disabled; Rust parity/readiness remains pending.');
  // P2 (D-672) + D-879: the legacy DB layer (database.ts, its migrations and runner) is deleted, so nothing can open,
  // create or migrate the music DB; its former importers refuse with LEGACY_DB_RETIRED (legacy-db-retirement.ts).

  // Register and load plugins (built-in + external from plugin-loader getPluginsDirectory())
  try {
    const { registerBuiltinPlugins } = await import('../plugins');
    const { ensurePluginsDirectory, copyBundledPlugins, loadAllPlugins } = await import('./services/plugin-loader');
    const { registerPluginProtocol } = await import('./services/plugin-protocol');

    // Register sas-plugin:// protocol handler
    registerPluginProtocol();
    console.log('[Main] Plugin protocol registered');

    // Ensure plugins directory exists and copy bundled plugins on first install/update
    ensurePluginsDirectory();
    copyBundledPlugins();

    // Register built-in plugins first (synths, samples, audio texture)
    await registerBuiltinPlugins();
    console.log('[Main] Built-in plugins registered');

    // Then discover and load external plugins from disk
    await loadAllPlugins();
    console.log('[Main] External plugins loaded');
  } catch (pluginError) {
    crashLogger.log('error', `Plugin initialization failed: ${pluginError}`);
    console.error('[Main] Plugin initialization failed:', pluginError);
    // Non-fatal — app works without plugins
  }

  // Register all tools with the in-process ToolRegistry (replaces MCP child process)
  try {
    registerAllTools();
    // The click follows this computer's setting on every open, also after an engine restart.
    const { METRONOME_SETTING_KEY, metronomeFollowsEngine } = await import('./services/metronome');
    const { onSharedEngineEvent: onEngineEvent } = await import('../audio-engine/engine-client');
    const { DomainEventBus: bus } = await import('./services/domain-event-bus');
    const { makeDomainEvent: event } = await import('../shared/types/domain-events');
    metronomeFollowsEngine(onEngineEvent, () => bus.getInstance().emit(event('settings:changed', { key: METRONOME_SETTING_KEY })));
    crashLogger.log('info', 'ToolRegistry initialized');
    console.log('[Main] ToolRegistry initialized');
  } catch (toolError) {
    crashLogger.log('error', `ToolRegistry initialization failed: ${toolError}`);
    console.error('[Main] ToolRegistry initialization failed:', toolError);
  }

  // Initialize the connection manager (before registerSetupHandlers(), which reads it)
  try {
    crashLogger.log('info', 'Creating connection manager...');
    console.log('[Main] === STEP 3: Creating connection manager ===');
    connectionManager = new ConnectionManager();
    const ownedConnectionManager = connectionManager;
    startupBoundary.own(() => ownedConnectionManager.destroy());
    console.log('[Main] === STEP 3 COMPLETE: Connection manager created ===');
    crashLogger.log('info', 'Connection manager created');
    console.log('[Main] Connection manager created:', !!connectionManager);

    // Handle connection manager errors
    connectionManager.on('error', (error) => {
      crashLogger.log('warn', `Connection manager error: ${error?.message || JSON.stringify(error)}`);
      // Don't crash the app on connection errors, just log them
    });

    // Start connection manager initialization (don't await - let it run in background)
    // The UI should load immediately while services connect
    connectionManager.initialize().catch(error => {
      crashLogger.log('error', `Connection manager initialization failed: ${error}`);
      console.error('[Main] Connection manager initialization failed:', error);
    });
    crashLogger.log('info', 'Connection manager initialization started');
    console.log('[Main] Connection manager initialization started (running in background)');
  } catch (connError) {
    crashLogger.log('error', `Connection manager creation failed: ${connError}`);
    console.error('[Main] Connection manager creation failed:', connError);
    // connectionManager remains null - IPC handlers will need to handle this
  }


  // CRITICAL: Set up IPC handlers BEFORE loading the page
  // This must happen even if some services failed to initialize
  console.log('[Main] Setting up IPC handlers...');
  console.log('[Main] Store is available:', !!store);
  console.log('[Main] MainWindow is available:', !!mainWindow);
  console.log('[Main] ConnectionManager is available:', !!connectionManager);

  // Only set up IPC if we have the required managers
  if (connectionManager) {
    setupIPC(mainWindow, connectionManager);
    console.log('[Main] IPC handlers setup complete');
  } else {
    crashLogger.log('error', 'Cannot setup IPC handlers - connection manager not initialized');
    console.error('[Main] Cannot setup IPC handlers - connection manager not initialized');
  }

  // Register setup handlers (wizard dependencies) AFTER connection manager is created
  console.log('[Main] Registering setup handlers...');
  registerSetupHandlers();
  console.log('[Main] Setup handlers registered');

  registerPluginHostHandlers(() => mainWindow);
  registerPluginManagementHandlers(requestRestart);
  registerChatPluginIpc(() => mainWindow);
  // S-645 (D-499): approvals wait only while this window is attached (visible, minimised or Cmd-H); otherwise they answer at once.
  setApprovalPresence(windowApprovalPresence(() => mainWindow, () => process.platform === 'darwin' && app.isHidden()));
  console.log('[Main] Plugin host + management + chat-plugin IPC handlers registered');

  // Wire up the v1 transition render lock. Stopping both decks while a
  // transition generates is the stop-the-world rule documented in CLAUDE.md;
  // the broadcaster pushes lock events to the renderer so useTransitionRenderState
  // can gate play buttons without round-tripping through the main process.
  try {
    const { configureTransitionRenderLock } = await import('./services/transition-render-lock');
    const { getSharedEngine } = await import('../audio-engine/engine-client');
    configureTransitionRenderLock({
      deckController: {
        async stopCueDeck() {
          try {
            const engine = await getSharedEngine();
            await engine.deckStop('loop-a');
          } catch (err) {
            console.error('[Main] stopCueDeck failed during render lock acquire:', err);
          }
        },
        async stopMainDeck() {
          try {
            const engine = await getSharedEngine();
            await engine.performanceDeckStopAndReset();
          } catch (err) {
            console.error('[Main] stopMainDeck failed during render lock acquire:', err);
          }
        },
        // S-059: every render lock (every kind, arrangement-prep included)
        // also holds the engine's counted arrangement lock — it stops the
        // arrangement and refuses arrangement.play until released.
        async setArrangementRenderLock(held, kind) {
          const engine = await getSharedEngine();
          const result = await engine.arrangementSetRenderLock(held, kind);
          if (!result.ok && result.errorCode !== 'METHOD_NOT_FOUND') {
            console.warn(`[Main] arrangement.setRenderLock(${held}, ${kind}) failed: ${result.error}`);
          }
          if (held && result.ok && result.data?.stoppedPlayback) {
            const { getPlaybackRuleEngine } = await import('./services/playback-rule-engine');
            getPlaybackRuleEngine().syncArrangementPlaying(false);
          }
        },
      },
      broadcaster: (event) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('transition:render-lock-event', event);
        }
      },
    });
    console.log('[Main] Transition render lock configured');
    // S-591C: the legacy arrangement runtime's engine-event wiring (S-059) is gone with that runtime (it forwarded
    // nothing unless the runtime had been built, which it never was once the music DB was retired).
    // S-374: scene levels — re-applied on every project (re)load / bind, kept in step with the engine.
    const { initSceneLevelEvents } = await import('./services/scene-level-service');
    await initSceneLevelEvents();
    // S-591C: the legacy arranger cloud sync (S-065) is removed; it failed with LEGACY_DB_RETIRED at every start.
  } catch (err) {
    console.error('[Main] Failed to configure transition render lock:', err);
  }

  // Freezing/unfreezing rewires a track ON the engine (clip swap + sound-chain
  // flip), so it must never run under a live deck. The render lock only covers
  // the render itself; this guard covers every freeze path — including cached
  // stems and unfreeze, which never acquire the lock.
  try {
    const { configureFreezePlaybackGuard, createDefaultFreezePlaybackStopper } = await import(
      './services/freeze-playback-guard'
    );
    configureFreezePlaybackGuard({ stopper: createDefaultFreezePlaybackStopper() });
    console.log('[Main] Freeze playback guard configured');
  } catch (err) {
    console.error('[Main] Failed to configure freeze playback guard:', err);
  }

  // S-591C: the S-259 freeze tempo watch (frozen stems marked stale on a tempo change, projects.tempo kept in step) is
  // no longer wired: it read the bound legacy project's DB rows, and no legacy project is ever bound (D-672).

  // S-277: a plugin that ignored the state it was given (engine S-275 verdict) — one notice per apply.
  try {
    const { startStateApplyFailedNotice } = await import('./services/state-apply-failed-notice');
    const { LegacyDatabaseRetiredError } = await import('../music-engine/legacy-db-retirement');
    const { onSharedEngineEvent } = await import('../audio-engine/engine-client');
    const { projectBindingService } = await import('../music-engine/services/project-binding-service');
    const { showToast } = await import('./toast-helper');
    startStateApplyFailedNotice({
      onEngineEvent: (listener) => onSharedEngineEvent(listener as never),
      currentProjectId: () => projectBindingService.getCurrentProject()?.id ?? null,
      // S-591C: no track names from the retired music DB (D-672): the notice names the plugin only (its own fallback).
      db: () => {
        throw new LegacyDatabaseRetiredError('state-apply notice');
      },
      notify: (message: string): void => showToast({ type: 'warning', title: 'Sound not loaded', message, duration: 8000 }),
    });
  } catch (err) {
    console.error('[Main] State-apply notice did not start:', err);
  }

  // S-037 (Steve, D-025): "Any plugin loaded onto a frozen track by any path is
  // setPluginEnabled(false)". The engine inserts every new plugin ENABLED and
  // is freeze-unaware; this bridge guard disables it when the track is frozen.
  try {
    const { installFrozenPluginLoadGuard } = await import('./services/frozen-plugin-load-guard');
    await installFrozenPluginLoadGuard();
    console.log('[Main] Frozen-track plugin-load guard installed');
  } catch (err) {
    console.error('[Main] Failed to install the frozen-track plugin-load guard:', err);
  }

  // Document-save progress → renderer. Drives the blocking "Saving Project…"
  // modal for every `.sas` write (⌘S, Save As, quit-prompt save, agent
  // project_save) — same forwarding pattern as the render-lock events above.
  try {
    const { configureProjectSaveProgressBroadcaster } = await import('./services/project-save-progress');
    configureProjectSaveProgressBroadcaster((event) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('project:save-progress', event);
      }
    });
  } catch (err) {
    console.error('[Main] Failed to configure project-save progress broadcaster:', err);
  }

  // S-591C: the startup sweeps of the legacy stem, vocal-render and resampled caches are no longer wired: each ran
  // only on the music DB, which this app never opens (D-672; the DB layer is deleted, D-879).

  // Core intents and goal verification are project-backed. Do not put this wiring
  // behind a retired music-DB lookup: failure must stop startup, not skip both.
  const { wireRustCoreStartup } = await import('./services/rust-core-startup');
  await wireRustCoreStartup();
  // Legacy DB intent undo remains unavailable until its core parity work lands.

  // S-591C: run summaries no longer count scenes / tracks from the music DB (S-392 M0): it is retired (D-672), so the
  // DB provider only ever added a retired-database summaryError; the recorder's base summary stands.

  // S-392 addendum (S-388 D11): goal-pinned checkpoints survive the history prune, and achieved goals release their
  // scope claims once their hold has passed (scope.released goal events) — at boot, then on an interval.
  try {
    const { registerPinnedCheckpointProvider } = await import('./services/checkpoint-pins');
    const { currentGoalCheckpointPins, sweepCurrentGoalClaims } = await import('./services/goals/goal-housekeeping');
    const { ACHIEVED_CLAIM_SWEEP_INTERVAL_MS } = await import('./services/goals/goal-claim-expiry');
    const { DomainEventBus } = await import('./services/domain-event-bus');
    const { makeDomainEvent } = await import('../shared/types/domain-events');
    registerPinnedCheckpointProvider('goals', currentGoalCheckpointPins);
    const sweep = (): void => {
      void sweepCurrentGoalClaims().then((released) => {
        const goals = new Map<string, { projectId: string; headSeq: number }>();
        for (const r of released) goals.set(r.goalId, { projectId: r.projectId, headSeq: r.headSeq });
        for (const [goalId, g] of goals) {
          DomainEventBus.getInstance().emit(
            makeDomainEvent('goal:updated', { projectId: g.projectId, goalId, fields: ['claims'], headSeq: g.headSeq }, { provenance: 'system' })
          );
        }
        if (released.length > 0) console.log(`[Main] Released ${released.length} expired achieved-goal claim(s)`);
      }).catch((err: unknown) => console.error('[Main] Achieved-claim sweep failed (non-fatal):', err));
    };
    sweep();
    setInterval(sweep, ACHIEVED_CLAIM_SWEEP_INTERVAL_MS).unref();
  } catch (err) {
    console.error('[Main] Goal ledger housekeeping wiring failed (non-fatal):', err);
  }

  registerCliInstallIpc();
  console.log('[Main] CLI installer IPC handlers registered');

  crashLogger.log('info', 'All IPC handlers registered');
  console.log('[Main] All IPC handlers successfully registered');

  // List all registered IPC handlers for debugging
  const handlers = (ipcMain as unknown as { _events?: Record<string, unknown> })._events || {};
  console.log('[Main] Registered IPC handlers:', Object.keys(handlers).filter(k => !k.startsWith('ELECTRON')));

  // S-481 (red team S3): a boot engine notice (core-only with no staged core) reaches the user once the UI is up.
  try {
    const { takeEngineBootNoticeForToast } = await import('./services/engine-impl-flag');
    const notice = takeEngineBootNoticeForToast(); // N8: once per boot
    if (notice) {
      const { showToast } = await import('./toast-helper');
      mainWindow.webContents.once('did-finish-load', () => {
        showToast({ type: 'error', title: notice.title, message: notice.message, duration: 15000 });
      });
    }
  } catch (err) {
    console.error('[Main] Engine boot notice could not be shown:', err);
  }

  // Words typed and not sent are kept in the page's storage, which reaches the disk only every few seconds. After a short
  // pause in typing it is written at once, so that they outlive a crash.
  {
    const { webContents } = mainWindow;
    let pause: ReturnType<typeof setTimeout> | undefined;
    webContents.on('input-event', (_event, { type }) => {
      if (type !== 'keyDown' && type !== 'rawKeyDown' && type !== 'char') return;
      clearTimeout(pause);
      pause = setTimeout(() => { if (!webContents.isDestroyed()) webContents.session.flushStorageData(); }, 500);
    });
  }

  // The last quit could not do a project's last save: said now, once.
  try {
    const { takeLastSaveNote } = await import('./services/last-save-note');
    const note = takeLastSaveNote(store);
    if (note) {
      const { showToast } = await import('./toast-helper');
      mainWindow.webContents.once('did-finish-load', () => {
        showToast({ type: 'warning', title: note.title, message: note.message, duration: 15000 });
      });
    }
  } catch (err) {
    console.error('[Main] The note about the last quit could not be shown:', err);
  }

  // NOW load the app after handlers are ready
  crashLogger.log('info', 'Loading app UI...');
  if (developmentUrl) {
    logger.info('Loading development renderer', 'Main');
    crashLogger.log('info', 'Loading development renderer');
    // In dev mode, Vite serves from root
    mainWindow.loadURL(developmentUrl).catch(err => {
      logger.error('Failed to load URL', err as Error, 'Main');
      crashLogger.log('error', `Failed to load URL: ${err}`);
    });
    
    // DevTools disabled by default - uncomment for debugging
    // mainWindow.webContents.openDevTools();
    
    // Handle load errors
    mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription) => {
      logger.error(`Failed to load: ${errorCode} - ${errorDescription}`, undefined, 'Main');
    });
    
    // Log console messages
    // Electron 35+ deprecates the positional (level, message, line, sourceId) arguments; read the details.
    mainWindow.webContents.on('console-message', ({ level, message, lineNumber, sourceId }) => {
      logger.debug(`Console [${level}]: ${message}`, 'Renderer');
      if (sourceId) logger.debug(`  Source: ${sourceId}:${lineNumber}`, 'Renderer');
    });
    
    // Check if window is visible (with error handling)
    // DISABLED: Commenting out periodic window state logging to reduce overhead
    /* setInterval(() => {
      try {
        if (mainWindow && !mainWindow.isDestroyed()) {
          logger.debug('Window state', 'Main', {
            visible: mainWindow.isVisible(),
            focused: mainWindow.isFocused(),
            minimized: mainWindow.isMinimized()
          });
        }
      } catch (error) {
        logger.debug('Error checking window state', 'Main', error);
      }
    }, 5000); */
  } else {
    // From dist/main, go up one level to dist, then into renderer
    const indexPath = path.join(__dirname, '../renderer/index.html');
    const win = ownedStartupWindow;
    const ownsWindow = () => mainWindow === win && !startupBoundary.failed &&
      !win.isDestroyed() && !win.webContents.isDestroyed();
    const recovery = localRendererRecovery({
      live: ownsWindow,
      visible: () => !isQuitting && !isServerMode() && win.isVisible() && !win.isMinimized(),
      load: () => win.loadFile(indexPath),
      report(stage) {
        const message = stage === 'load' ? 'Failed to load the local workstation' : 'Unable to display recovery options';
        logger.error(message, undefined, 'Main');
        crashLogger.log('error', message);
      },
      async prompt(retry) {
        const result = await dialog.showMessageBox(win, {
          type: 'error',
          message: 'The workstation could not open.',
          detail: retry ? 'Try loading the workstation again.' : 'Quit and reopen the app to try again.',
          buttons: retry ? ['Retry', 'Quit'] : ['Quit'],
          defaultId: 0,
          cancelId: retry ? 1 : 0,
        });
        return retry && result.response === 0;
      },
      quit: () => app.quit(),
    });
    startupRecovery = recovery;
    const showFailure = () => { void recovery.present(); };
    win.on('hide', recovery.hidden);
    win.on('minimize', recovery.hidden);
    win.on('show', showFailure);
    win.on('restore', showFailure);
    win.once('closed', () => {
      win.off('hide', recovery.hidden);
      win.off('minimize', recovery.hidden);
      win.off('show', showFailure);
      win.off('restore', showFailure);
      if (startupRecovery === recovery) startupRecovery = undefined;
    });
    // Events can arrive late for a previous attempt. Only the owned promise can prompt.
    win.webContents.on('did-fail-load', (_event, code, _description, _url, mainFrame) => {
      if (mainFrame && code !== -3 && ownsWindow()) crashLogger.log('error', 'Main frame load failed: ' + code);
    });
    void recovery.start();

    // DevTools disabled in production - uncomment for debugging
    // mainWindow.webContents.openDevTools();
    
    // Log console messages from renderer
    mainWindow.webContents.on('console-message', ({ level, message, lineNumber, sourceId }) => {
      console.log(`[Renderer Console ${level}]: ${message}`);
      if (sourceId) console.log(`  Source: ${sourceId}:${lineNumber}`);
    });
  }

  // Its own page stays; a web address opens in the browser.
  stayOnPage(mainWindow.webContents, (address) => shell.openExternal(address));

  // On macOS, closing the window must NOT destroy the window or stop the audio
  // engine — the app stays resident in the dock (see 'window-all-closed'). The
  // old handler destroyed the window and stopped the engine on every close;
  // reopening then re-ran createWindow()'s process-global init and crashed with
  // "Attempted to register a second handler" (black screen), while the engine
  // was left dead in an endless ECONNREFUSED reconnect loop. Instead we hide the
  // single window and re-show it on 'activate'. The engine is stopped only on a
  // real quit, in the 'before-quit' handler below.
  systemEnd.watch(mainWindow, 'query-session-end', 'session-end');
  if (process.platform !== 'win32') systemEnd.watch(powerMonitor, 'shutdown');
  mainWindow.on('close', (event) => {
    if (restartCommitted) return;
    routeWindowClose(event, process.platform, isQuitting, holdRecordingClose, () => {
      // Hide first. Keep the engine PROCESS alive (instant reopen, no re-init
      // crash path) but stop any audio so a scene/deck doesn't keep playing with
      // no window, and close every native plugin/FX editor window (S-046,
      // D-031). Neither is awaited: a slow engine never holds the hide. The
      // editors stay closed when 'activate' re-shows the window.
      hideWindowOnClose(mainWindow, {
        stopAllPlayback: stopAllPlaybackOnHide,
        closeAllPluginEditors: closePluginEditorsOnHide,
      });
      console.log('[Main] Window hidden on close (macOS); stopping playback and closing plugin editors, engine kept alive');
    }, () => app.quit());
  });

  // Services already initialized and IPC handlers set up before loading the page
  // This section is now just for starting additional services
    
    // Start test server for programmatic testing
    if (startTestServer) {
      import('./simple-test-server').then(({ SimpleTestServer }) => {
        const testServer = new SimpleTestServer();
        if (connectionManager) {
          testServer.setConnectionManager(connectionManager);
        }
        testServer.start();
        crashLogger.log('info', 'Test server started on port 7654');
      }).catch(error => {
        crashLogger.log('error', 'Failed to start test server: ' + error.message);
        console.error('[TestServer] Failed to start:', error);
      });
    }

    // S-591C: the Errantry test bridge (ERRANTRY_TEST=1) is no longer wired: it installed with the music DB
    // (the DB handle for /errantry/db/query; blank fixtures created and reset through it), which is retired at
    // startup (D-672), so it never came up. A bridge over the engine core is new work.
    
    // Wire the shared mutation broadcaster so both `/api/v1/execute` AND the
    // in-process `host.executeAppTool` path reach the renderer's reload hook.
    // (Resolves the C-1 / C-14 split documented in
    // docs/chat-cli-architecture.md — used to be wired only on the api-server
    // surface, so any mutation through executeAppTool would silently fail to
    // refresh the UI.)
    import('./services/mutation-broadcaster').then(({ broadcastMutationsTo }) => broadcastMutationsTo(() => mainWindow));

    // Wire alt-track round-robin: subscribe to the engine's per-loop-cycle
    // `deckBoundary` push so grouped alternatives rotate one member per loop
    // on loop-a. Idempotent; survives engine reconnects (the subscription is
    // registered through onSharedEngineEvent).
    import('./services/alt-track-playback-service').then(({ getAltTrackPlaybackService }) => {
      getAltTrackPlaybackService().start();
    });

    // S-921 (D-726): loop-a's playing scene vs its queued scene (a switch waits for the loop's end), from the
    // engine's push; the Scenes list highlights the queued one and keeps the progress bar on the playing one.
    import('./services/scene-queue-state')
      .then(async ({ startSceneQueueTracking, getSceneQueueTracker }) => {
        await startSceneQueueTracking();
        getSceneQueueTracker().onChange((snapshot) => {
          if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('deck:scene-queue-changed', snapshot);
        });
      })
      .catch((err: unknown) => console.warn('[SceneQueue] tracking did not start:', err));

    // Wire document dirty-tracking: subscribe to the DomainEventBus and push
    // "unsaved changes" state to the renderer (the ● / "Edited" indicator). The
    // Save-changes prompt (quit / switch) reads the same flag.
    import('./services/document-dirty-service').then(
      ({ initDocumentDirtyTracking, setDocumentDirtyBroadcaster, getDocumentDirtyState }) => {
        initDocumentDirtyTracking();
        setDocumentDirtyBroadcaster((state) => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('document:dirty-changed', state);
            // Native macOS unsaved-changes affordance (dot in the close button).
            if (process.platform === 'darwin') {
              mainWindow.setDocumentEdited(state.dirty);
            }
          }
        });
        ipcMain.handle('document:get-dirty-state', () => getDocumentDirtyState());
      }
    );

    // Wire sidechain refresh: a DomainEventBus subscriber that re-derives
    // kick onsets and re-pushes every configured panel-bus ducker after
    // kick-affecting mutations (MIDI writes, track add/delete/role, scene
    // bars/meter). See services/sidechain-refresh-service.ts.
    import('./services/sidechain-refresh-service').then(({ initSidechainRefresh }) => {
      initSidechainRefresh();
    });

    // Wire EntityResolver telemetry to the structured metrics log. The
    // resolver samples 1% of resolutions by default and feeds them through
    // this listener; they surface in main.log under [MetricsEvent
    // entity_resolution]. Future weight-tuning starts here — grep main.log
    // for status='ambiguous' or status='not_found' to see selectors the
    // deterministic scoring missed. Closes the residual follow-up in §2.6
    // of docs/chat-cli-architecture.md.
    Promise.all([
      import('./services/entity-resolver'),
      import('./services/metrics-logger'),
    ]).then(([{ setResolutionTelemetryListener }, { logMetricsEvent }]) => {
      setResolutionTelemetryListener((event) => {
        logMetricsEvent('entity_resolution', {
          status: event.status,
          success: event.success,
          selector: event.cleanedSelector,
          // Only ship the small high-signal fields — full token dump would
          // dwarf the structured event and isn't useful at the sample
          // sites we care about.
          hints: {
            role: event.selectorHints.role,
            plugin: event.selectorHints.pluginHint,
            state: event.selectorHints.state,
            position: event.selectorHints.position,
            category: event.selectorHints.category,
          },
          topCandidates: event.topCandidates,
          ...(event.gap !== undefined && { gap: event.gap }),
        });
      });
    }).catch((err) => {
      console.warn('[main] failed to wire EntityResolver telemetry:', err);
    });

    // Start SAS API server (REST API for CLI / AI agents)
    import('./api-server').then(({ SASApiServer }) => {
      const apiServer = new SASApiServer();
      startupBoundary.own(() => apiServer.stop());
      // Wire mutation broadcast to renderer so UI updates when AI agents mutate state
      apiServer.setMutationBroadcaster((event: string, data: unknown) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(`mutations:${event}`, data);
        }
      });
      // Wire typed domain event broadcast — lets the UI patch local state
      // from granular events instead of the blunt reload triggered above.
      // The two channels coexist during Phase 1a rollout.
      apiServer.setDomainEventBroadcaster((event) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('domain:event', event);
        }
      });
      apiServer.setQuit((discardUnsaved) => { quitWithoutUnsaved = discardUnsaved; app.quit(); });
      // Engine event subscription happens later in initializeEngineStateManager
      // Store reference so engine events can be wired up
      (globalThis as Record<string, unknown>).__sasApiServer = apiServer;
      // S-387: publish the door (port + this boot's CLI token) in api.json in the runtime folder (getRuntimeDir; 0600).
      apiServer.enableDiscoveryFile();
      apiServer.start();
      crashLogger.log('info', `SAS API server started on port ${apiServer.getPort()}`);

      // Native MCP server — sole MCP transport as of Commit D. Owns
      // mcp.json (in getRuntimeDir) on port 19100 (the historical
      // DeclarAgent port, kept for client-config compat). Override via
      // SAS_NATIVE_MCP_PORT for parallel test runs.
      // E12: no MCP door in the server mode (it has no token; agents use the authenticated API).
      if (!isServerMode()) Promise.all([import('./mcp-server'), import('./services/tool-port')]).then(([{ SasMcpServer }, { openToolPort }]) => {
        const mcpServer = new SasMcpServer({
          port: parseInt(process.env.SAS_NATIVE_MCP_PORT || '', 10) || undefined,
        });
        startupBoundary.own(() => mcpServer.stop());
        (globalThis as Record<string, unknown>).__sasNativeMcpServer = mcpServer;
        return openToolPort(mcpServer).then(() => {
          crashLogger.log('info', `Native MCP server started on port ${mcpServer.getPort()}`);
        });
      }).catch(error => {
        crashLogger.log('error', 'Native MCP server failed to start: ' + (error instanceof Error ? error.message : String(error)));
        // Non-fatal — agents that don't need MCP (CLI, HTTP-direct) still work.
      });
    }).catch(error => {
      crashLogger.log('error', 'Failed to start SAS API server: ' + (error instanceof Error ? error.message : String(error)));
      console.error('[SASApiServer] Failed to start:', error);
    });

    // Initialize Surge manager
    surgeManager.init(mainWindow);
    
    // Set up Surge IPC handlers
    ipcMain.on('check-surge-status', async () => {
      const status = await surgeManager.checkInstallation();
      mainWindow?.webContents.send('surge-status-update', status);
    });
    
    ipcMain.on('install-surge', async () => {
      // Use the SurgeManager to install Surge XT automatically
      await surgeManager.installSurge();
    });

    // NOTE: Audio engine is already started before createWindow() in the app initialization
    // (see "AUTO-START AUDIO ENGINE" section above). Do NOT start it again here to avoid
    // race conditions and "Failed to bind to port" errors.

    crashLogger.log('info', 'Additional services configured');

    // Update connection status (only if connectionManager was successfully initialized)
    if (connectionManager) {
      connectionManager.on('status-change', (status) => {
        try {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('connection:status-change', status);
          }
        } catch (error) {
          logger.debug('Error sending connection status update', 'Main', error);
          // Non-critical error - connection status updates can fail safely
        }
      });

      // Forward structure violation events to renderer
      connectionManager.on('structure-violation', (data) => {
        try {
          if (mainWindow && !mainWindow.isDestroyed()) {
            console.log('[Main] Forwarding structure-violation to renderer:', data);
            mainWindow.webContents.send('structure-violation', data);
          }
        } catch (error) {
          logger.debug('Error sending structure-violation event', 'Main', error);
        }
      });

      connectionManager.on('structure-valid', () => {
        try {
          if (mainWindow && !mainWindow.isDestroyed()) {
            console.log('[Main] Forwarding structure-valid to renderer');
            mainWindow.webContents.send('structure-valid');
          }
        } catch (error) {
          logger.debug('Error sending structure-valid event', 'Main', error);
        }
      });
    }

  mainWindow.on('closed', () => {
    crashLogger.log('info', 'Main window closed');
    mainWindow = null;
    // Clear the window creation guard so a new window can be created (e.g., on macOS dock click)
    (global as Record<string, unknown>)['__SAS_WINDOW_CREATING__'] = false;
  });
  
  // Crash detection for the renderer process ('render-process-gone' replaced the removed 'crashed' event)
  mainWindow.webContents.on('render-process-gone', (event, details) => {
    crashLogger.logCrash('Renderer process gone', new Error(`Details: ${JSON.stringify(details)}`));
    logger.error('Renderer process gone', new Error(JSON.stringify(details)), 'Main');
    trackRendererCrash(details.reason || 'unknown');
  });
}

// Setup logging IPC handlers - will be registered in app.whenReady()
// Use removeHandler before handle to prevent "second handler" errors
function setupLoggingHandlers() {
  // Remove any existing handlers first (defensive against duplicate registration)
  const handlers = [
    'get-log-path',
    'open-log-folder',
    'logging:get-path',
    'logging:get-directory',
    'logging:open-folder',
    'logging:is-enabled',
  ];

  handlers.forEach(channel => {
    try {
      ipcMain.removeHandler(channel);
    } catch {
      // Handler didn't exist, that's fine
    }
  });

  ipcMain.handle('get-log-path', () => {
    return crashLogger.getLogsDirectory();
  });

  ipcMain.handle('open-log-folder', () => {
    shell.openPath(crashLogger.getLogsDirectory());
  });

  ipcMain.handle('logging:get-path', () => {
    return getLogPath();
  });

  ipcMain.handle('logging:get-directory', () => {
    return getLogsDirectory();
  });

  ipcMain.handle('logging:open-folder', () => {
    shell.openPath(getLogsDirectory());
  });

  ipcMain.handle('logging:is-enabled', () => {
    return isLoggingEnabled();
  });

  registerLogFileHandlers();
}

/**
 * S-484 (ADR 0011, the app half): Settings → Diagnostics (Off / Normal / Verbose) and "Save diagnostics bundle…".
 * The service is handed to the engine manager here, so only the running app (never a test) makes the log folders
 * and the salt, and only on an engine core launch (D-418).
 */
function setupDiagnosticsHandlers(): void {
  // r2 (legacy check SHOULD 2): installDiagnosticsIpc never throws and never awaits; the guard here is belt and braces,
  // so no diagnostics failure can stop or delay the legacy engine's start below.
  try {
    installDiagnosticsIpc({
      createService: getDiagnosticsService,
      setEngineDiagnostics,
      pickSavePath: async (defaultPath: string): Promise<string | null> => {
        const pick = await dialog.showSaveDialog({
          title: 'Save diagnostics bundle',
          defaultPath,
          filters: [{ name: 'Zip', extensions: ['zip'] }],
        });
        return pick.canceled || !pick.filePath ? null : pick.filePath;
      },
      reveal: (file: string): void => shell.showItemInFolder(file),
      names: async () => (await import('./services/core-notice-names')).openSongLogNames(),
      manifest: (): Record<string, unknown> => ({ appVersion: app.getVersion(), packaged: app.isPackaged }),
    });
  } catch (err: unknown) {
    console.warn(`[Main] Settings → Diagnostics unavailable: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** S-550 (A5): "Open a copy in the new engine…" (the copy converter's three clicks). */
function setupSongVisualsHandlers(): void {
  try {
    installSongVisualsIpc();
  } catch (err: unknown) {
    console.warn(`[Main] song films are unavailable: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function setupConvertCopyHandlers(): void {
  try {
    installConvertCopyIpc();
  } catch (err: unknown) {
    console.warn(`[Main] the copy converter is unavailable: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// S-484: the app's diagnostic log ends its session (`session.end`) when the app goes.
app.on('will-quit', () => {
  try {
    installAppDiagLog(null);
  } catch {
    // a diagnostics failure never holds up the quit
  }
});

/** Windows and Linux name a song dropped on the app's icon on the command line; macOS sends `open-file` (below). */
function openSongFromCommandLine(argv: readonly string[], cwd: string): void {
  if (process.platform === 'darwin') return;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { requestOpenFile, songFromCommandLine } = require('./services/core-open-file') as typeof import('./services/core-open-file');
  const song = songFromCommandLine(argv, cwd);
  if (song) requestOpenFile(song);
}
openSongFromCommandLine(process.argv, process.cwd()); // queued until the boot marks the opener ready

/** A person opens Studio while it runs without a window: from then on it is in the Dock like any other. */
function leaveServerMode(): void {
  if (isServerMode() && process.platform === 'darwin') app.setActivationPolicy('regular');
}

// Handle second instance attempts (focus existing window)
app.on('second-instance', (_event, commandLine, workingDirectory) => {
  if (serverModeRequested(commandLine, {})) return; // it runs already, and nobody asked for its window
  console.log('Second instance detected, focusing existing window...');

  if (mainWindow) {
    leaveServerMode();
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }

    // Bring window to front
    mainWindow.show();
    mainWindow.focus();

    // On macOS, also bring app to front
    if (process.platform === 'darwin') {
      void app.dock?.show();
      app.dock?.bounce('informational');
    }

    // Flash the window frame to indicate it's already running
    mainWindow.flashFrame(true);
    setTimeout(() => {
      mainWindow?.flashFrame(false);
    }, 1000);
  }
  openSongFromCommandLine(commandLine, workingDirectory);
});

// S-483 (doc 12 §2.2): a .sasproject from Finder (double-click, Dock drop). Registered before ready: the event can
// fire during launch, and core-open-file queues it until the boot below marks the opener ready.
app.on('open-file', (event, filePath) => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { requestOpenFile } = require('./services/core-open-file') as typeof import('./services/core-open-file');
  if (requestOpenFile(filePath)) event.preventDefault();
});

// Register custom protocol for plugin UI bundles — must be before app.whenReady()
registerPluginScheme();

// This method will be called when Electron has finished initialization
app.whenReady().then(() => startupBoundary.run(async () => {
    crashLogger.log('info', 'App ready event fired');

    // S-700 (dev-only, never packaged): SAS_TRIAL_OFFLINE=1: every Electron session (the renderer's fonts included)
    // cancels non-local web requests, installed before any window opens
    try {
      (await import('./services/trial-offline')).installOfflineSessionGuard();
    } catch (offlineErr) {
      crashLogger.log('error', 'Trial offline session guard failed:', offlineErr);
    }

    // The application menu: the standard menus with an arrangement-aware Edit
    // menu (S-099). Replaces Electron's default before any window opens.
    try {
      const { installAppMenu, askRecordingClose } = await import('./app-menu');
      const { storeRecordingLab } = await import('./services/store-recording-lab');
      const recording = storeRecordingLab() ? await import('./services/core-recording-store') : undefined;
      reserveQuit = recording?.reserveRecordingQuit;
      const control = recording?.recordingControl;
      if (control) {
        holdRecordingClose = recordingCloseGuard(
          control.read,
          phase => askRecordingClose(mainWindow, phase, () => control.read().phase),
          () => dialog.showErrorBox('Recording status unknown', 'Check the Recorder before closing the window.'),
        );
      }
      installAppMenu(control);
    } catch (menuErr) {
      crashLogger.log('warn', 'App menu install failed (keeping the default):', menuErr);
    }
    // S-390: the CommandGateway performs ui.* commands in the main window (none / closed → ui_unavailable).
    try {
      const { CommandGateway } = await import('./services/command-gateway');
      CommandGateway.getInstance().setWindowProvider(() => mainWindow);
    } catch (gatewayErr) {
      crashLogger.log('warn', 'CommandGateway wiring failed (ui_* tools answer ui_unavailable):', gatewayErr);
    }

    // Auto-install/update the bundled "Import S&S scene" Ableton extension into
    // Live's user-extension folder (macOS, idempotent, only if Ableton is present).
    void import('./services/ableton-extension-installer')
      .then(({ installAbletonExtensionDefault }) => installAbletonExtensionDefault())
      .then((r) =>
        crashLogger.log('info', `Ableton extension auto-install: ${r.action}${r.reason ? ` (${r.reason})` : ''}`)
      )
      .catch((e) => crashLogger.log('error', 'Ableton extension auto-install failed:', e));

    // Setup logging IPC handlers
    setupLoggingHandlers();
    // S-484: Settings → Diagnostics (the engine core's diagnostic log; installed before any engine start)
    setupDiagnosticsHandlers();
    setupConvertCopyHandlers();
    setupSongVisualsHandlers();

    // ============================================================================
    // STARTUP LOG RETENTION
    // Prune accumulated per-session / per-generation log files older than a week
    // (CrashLogger session-*.log, LLMRequestLogger *.md) so we never let logs
    // grow without bound on an end user's disk.
    // ============================================================================
    try {
      const { runStartupLogRetention } = await import('./log-retention');
      const retention = runStartupLogRetention();
      const deleted = retention.reduce((n, r) => n + r.deleted, 0);
      const freedMb = retention.reduce((n, r) => n + r.freedBytes, 0) / (1024 * 1024);
      if (deleted > 0) {
        crashLogger.log('info', `Log retention: pruned ${deleted} old log file(s), freed ${freedMb.toFixed(1)}MB`);
      }
    } catch (error) {
      crashLogger.log('error', 'Startup log retention sweep failed:', error);
    }

    // ============================================================================
    // NDJSON RENDERER LOG CAPTURE - For Claude Code self-validation
    // Rotates at 10MB, keeping 4 generations (~50MB max) to bound disk usage.
    // ============================================================================
    const rendererLogPath = rendererLogPathUnder(os.homedir(), getConsistentUserDataPath());
    let rollingLogger: import('./rolling-file-logger').RollingFileLogger | null = null;

    try {
      const { RollingFileLogger } = await import('./rolling-file-logger');
      rollingLogger = new RollingFileLogger({
        filePath: rendererLogPath,
        maxFileSize: 10 * 1024 * 1024, // 10MB per file
        maxFiles: 4                     // keep 4 rotated generations → ~50MB total
      });
      crashLogger.log('info', `Renderer log capture enabled (rotating, ~50MB max): ${rendererLogPath}`);

      ipcMain.on('renderer-log', (_evt, msg: { level: string; ts: number; tag?: string; payload: unknown[] }) => {
        try {
          // Build NDJSON entry with source info
          const entry = {
            src: 'renderer',
            level: msg.level,
            ts: msg.ts,
            timestamp: new Date(msg.ts).toISOString(),
            tag: msg.tag || undefined,
            args: msg.payload
          };

          // Write as newline-delimited JSON (one object per line)
          rollingLogger?.write(JSON.stringify(entry));
        } catch (err) {
          // Don't break the app if logging fails
          console.error('Failed to write renderer log:', err);
        }
      });
    } catch (error) {
      crashLogger.log('error', 'Failed to set up renderer log capture:', error);
    }

    // Clean up on quit
    app.on('quit', () => {
      rollingLogger?.close();
    });

    // Rust-only candidate: do not read/replay legacy electron-store input settings on
    // connect/reconnect. Durable core-owned input latency/settings remain a parity prerequisite.
    console.warn('[Main] Core-owned durable input settings are pending; legacy input settings replay is disabled');

    // ============================================================================
    // AUTO-START AUDIO ENGINE (the legacy engine)
    // Must happen before createWindow() so the legacy bridge has an engine to connect to
    // ============================================================================
    // S-700 (dev-only, never packaged): the trial guards' boot lines (a trial driver asserts on them), before the
    // engine starts; nothing is logged when no trial switch is set
    try {
      (await import('./services/trial-core-guards')).logTrialCoreGuardBootLines();
      (await import('./services/trial-offline')).logTrialOfflineBootLine();
    } catch (trialGuardError) {
      crashLogger.log('error', 'Trial guard boot lines failed:', trialGuardError);
    }

    try {
      const { getAudioEngineManager } = await import('./services/audio-engine-manager');
      const audioEngineManager = getAudioEngineManager();
      startupBoundary.own(() => audioEngineManager.stopOwnedStartupChild());
      // S-880 P10b: one engine, the core. A missing staged core fails clearly; there is no other engine.
      audioEngineManager.assertCoreStaged();
      // D653/D660: the old trial backup gate reads the legacy DB. A Rust-only
      // candidate never installs it; copy import has its own pending review.

      // Check if audio engine binary exists
      if (audioEngineManager.binaryExists()) {
        crashLogger.log('info', 'Starting audio engine...');
        console.log(`[Main] Starting audio engine (${audioEngineManager.getProfile().displayName})...`);
        const status = await audioEngineManager.start();
        if (status.status === 'running') {
          console.log(`[Main] Audio engine started successfully (PID: ${status.pid}, Port: ${status.port})`);
          crashLogger.log('info', `Audio engine started (PID: ${status.pid})`);
        } else {
          console.error('[Main] Audio engine failed to start:', status.error);
          crashLogger.log('error', `Audio engine failed to start: ${status.error}`);
          throw new Error(status.error || 'Rust engine did not reach running state');
        }
      } else {
        throw new Error('The engine core is missing; there is no other engine to start');
      }
    } catch (audioEngineError) {
      engineDidNotStart = true;
      console.error('[Main] Error starting audio engine:', audioEngineError);
      crashLogger.log('error', 'Error starting audio engine:', audioEngineError);
      throw audioEngineError;
    }

    crashLogger.log('info', 'Calling createWindow()...');
    await createWindow();
    crashLogger.log('info', 'createWindow() completed');

    // S-483: open-file requests (queued during launch) now go through the one open path.
    try {
      const { markOpenFileReady, makeCoreOpenFileOpener } = await import('./services/core-open-file');
      const [{ runExclusiveProjectTransition }, { switchToProjectById }, { coreProjectId, isProjectArchivePath }, { promptSaveIfDirty }, { toast }, { REFUSE_LEGACY_IN_CORE_ONLY }] =
        await Promise.all([
          import('./services/project-transition-guard'),
          import('./services/project-switch-service'),
          import('../shared/types/project-ref'),
          import('./services/save-prompt-service'),
          import('./toast-helper'),
          import('./services/core-project-session'),
        ]);
      markOpenFileReady(
        makeCoreOpenFileOpener({
          runExclusive: (label, fn) => runExclusiveProjectTransition('open-file', label, fn),
          promptSave: () => promptSaveIfDirty(mainWindow, 'open'),
          // Re-read N7: the loading overlay is up for the open, as for an open from the Projects list.
          open: async (packagePath, discardUnsaved) => {
            const hooks = {
              discardUnsaved,
              broadcastLoadingState: (loading: boolean) => {
                if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('project:loadingState', { loading });
              },
            };
            if (!isProjectArchivePath(packagePath)) {
              if (!mainWindow || mainWindow.isDestroyed()) return switchToProjectById(coreProjectId(packagePath), hooks);
              const { openForPerson } = await import('./services/cloud-project');
              return openForPerson(mainWindow, packagePath, hooks, (state) => {
                if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('project:loadingState', state);
              });
            }
            const { openProjectArchive } = await import('./services/project-archive');
            const opened = await openProjectArchive(packagePath, hooks);
            if (opened.success && opened.warnings.length > 0) toast.warning('Opened as a new project', opened.warnings.join('\n'), 20_000);
            return opened;
          },
          showError: (message) => toast.error("Couldn't open the project", message, 10000),
          refuseLegacy: () => toast.error("Couldn't open the project", REFUSE_LEGACY_IN_CORE_ONLY, 10000),
        })
      );
    } catch (openFileErr) {
      // Red team N10: a queued Finder open must not vanish silently.
      console.error('[Main] Could not wire open-file requests (a Finder open of a .sasproject will be ignored):', openFileErr);
      crashLogger.log('error', 'open-file wiring failed', openFileErr);
    }

    // Initialize EngineStateManager to receive events from audio engine
    // This must happen after both the audio engine and window are ready
    try {
      if (mainWindow) {
        crashLogger.log('info', 'Initializing EngineStateManager...');
        const { getEngineStateManager } = await import('./services/engine-state-manager');
        const { getSharedEngine } = await import('../audio-engine/engine-client');

        const engine = await getSharedEngine();
        const stateManager = getEngineStateManager();
        await stateManager.initialize(engine, mainWindow);
        crashLogger.log('info', 'EngineStateManager initialized successfully');

        // Wire engine events to API server SSE
        const apiServer = (globalThis as Record<string, unknown>).__sasApiServer;
        if (apiServer && typeof (apiServer as { subscribeToEngineEvents?: unknown }).subscribeToEngineEvents === 'function') {
          (apiServer as import('./api-server').SASApiServer).subscribeToEngineEvents(engine);
          crashLogger.log('info', 'API server subscribed to engine events');
        }

        // Initialize PlaybackRuleEngine with engine and projectBindingService
        crashLogger.log('info', 'Initializing PlaybackRuleEngine...');
        const { getPlaybackRuleEngine } = await import('./services/playback-rule-engine');
        const { projectBindingService } = await import('../music-engine/services/project-binding-service');
        const ruleEngine = getPlaybackRuleEngine();
        ruleEngine.initialize(engine, projectBindingService);
        crashLogger.log('info', 'PlaybackRuleEngine initialized successfully');

        // Initialize synth track pool (pre-loads Surge XT to avoid playback pauses)
        try {
          crashLogger.log('info', 'Initializing TrackPoolService...');
          const { getTrackPoolService } = await import('./services/track-pool-service');
          const poolService = getTrackPoolService();
          poolService.initialize(engine, ruleEngine).catch((poolError: unknown) => {
            console.error('[Main] TrackPool initialization error:', poolError);
            // Non-fatal — generation falls back to direct plugin loading
          });
          crashLogger.log('info', 'TrackPoolService initialization started (async)');
        } catch (poolImportError) {
          crashLogger.log('error', 'Failed to import TrackPoolService:', poolImportError);
          // Non-fatal — pool is purely an optimization
        }
      }
    } catch (engineStateError) {
      crashLogger.log('error', 'Failed to initialize EngineStateManager:', engineStateError);
      console.error('[Main] EngineStateManager initialization error:', engineStateError);
      // Non-fatal - app can continue without real-time state sync
    }

    // Track analytics (anonymous - no personal info)
    trackInstallIfFirstRun(); // Only fires once on first install
    trackSessionStart(); // Fires every app launch for session tracking

    // Check for app updates (non-blocking, silent on failure); not in the server mode (E12: nobody sees the notice).
    if (!isServerMode()) import('./services/update-checker').then(({ initUpdateChecker }) => {
      initUpdateChecker(mainWindow!);
    }).catch(() => {
      // Silent — update checks are non-critical
    });

    // #591: a preset map earlier versions kept in the REAPER FXChains folder is copied once into userData (copy only)
    void import('./services/preset-map-migration')
      .then(({ migrateLegacyPresetMapOnce }) => migrateLegacyPresetMapOnce())
      .catch((error: unknown) => crashLogger.log('warn', 'Preset map copy did not run:', error));
    // Install the legacy engine presets (SurgeXT plugin states for the legacy engine)
    try {
      crashLogger.log('info', 'Checking engine preset installation...');
      // S-702: runs after createWindow, so the renderer is told to re-read the status when it finishes
      const outcome = await installPresetsAndNotify();
      crashLogger.log('info', 'Engine preset installation outcome:', outcome);
      trackPresetInstallSuccess();
    } catch (error) {
      crashLogger.log('error', 'Error during engine preset installation:', error);
      trackPresetInstallFailed(error instanceof Error ? error.message : String(error));
      // Non-fatal - app can continue without the legacy engine presets
    }

    // Auto-install the semantic patch index pack (33 MB — small enough for a
    // silent background fetch). Powers the default preset-selection path
    // (vector-proximity retrieval); on any failure the legacy random pick keeps
    // serving, so this is fire-and-forget non-fatal.
    void (async (): Promise<void> => {
      try {
        // S-700 (dev-only, never packaged): SAS_TRIAL_OFFLINE=1 skips the 33 MB auto-download before it asks
        if ((await import('./services/trial-offline')).refuseOffline('the sas-patch-index-pack auto-download')) return;
        const { PackDownloadService } = await import('./services/pack-download-service');
        if (!(await PackDownloadService.isCurrent('sas-patch-index-pack'))) {
          crashLogger.log('info', 'Downloading semantic patch index pack…');
          const result = await PackDownloadService.startDownload('sas-patch-index-pack', mainWindow);
          crashLogger.log('info', 'Patch index pack install:', result);
        }
      } catch (error) {
        crashLogger.log('error', 'Patch index pack auto-install failed (non-fatal):', error);
      }
    })();

    // #608: resume the Loop & Sample Library's key pass (a cancelled or interrupted install leaves rows to analyse);
    // background and non-fatal: a loop whose key is not analysed yet browses as "key unknown".
    void (async (): Promise<void> => {
      try {
        const { resumeLibraryKeyAnalysis } = await import('./services/loop-library');
        await resumeLibraryKeyAnalysis();
      } catch (error) {
        crashLogger.log('error', 'Library key pass resume failed (non-fatal):', error);
      }
    })();

    // Install audio tool binary (file-IO ops: analyze, trim, time-stretch, effects)
    try {
      crashLogger.log('info', 'Checking audio tool installation...');
      const { AudioToolInstallerService } = await import('./services/audio-tool-installer');
      await AudioToolInstallerService.install();
      const audioStatus = AudioToolInstallerService.getInstallationStatus();
      crashLogger.log('info', 'Audio tool installation status:', audioStatus);
      if (audioStatus.installed) {
        trackAudioToolInstallSuccess();
      }
    } catch (error) {
      crashLogger.log('error', 'Error during audio tool installation:', error);
      trackAudioToolInstallFailed(error instanceof Error ? error.message : String(error));
      // Non-fatal - app can continue without audio tool
    }

    // Install stem splitter binary (optional — for audio stem separation)
    try {
      const { StemSplitterInstallerService } = await import('./services/stem-splitter-installer');
      await StemSplitterInstallerService.install();
      const stemStatus = StemSplitterInstallerService.getInstallationStatus();
      crashLogger.log('info', 'Stem splitter installation status:', stemStatus);
    } catch (error) {
      crashLogger.log('warn', 'Stem splitter installation skipped:', error);
      // Non-fatal - stem splitting is an optional feature
    }

    // ============================================================================
    // AUTO-COMPLETE WIZARD (E2E testing mode)
    // When AUTO_COMPLETE_WIZARD=true, programmatically complete the setup wizard
    // so the app is fully initialized without any user interaction.
    // ============================================================================
    if (process.env.AUTO_COMPLETE_WIZARD === 'true') {
      console.log('[E2E] AUTO_COMPLETE_WIZARD mode — completing setup wizard programmatically');
      try {
        // Step 1: Audio engine is already started above (AUTO-START AUDIO ENGINE section)
        console.log('[E2E] Step 1: Audio engine already started');

        // Step 2: Install Surge XT if not already installed
        const surgeStatus = await surgeManager.checkInstallation();
        if (!surgeStatus.installed) {
          console.log('[E2E] Step 2: Installing Surge XT...');
          const surgeResult = await surgeManager.installSurge();
          if (surgeResult) {
            console.log('[E2E] Step 2: Surge XT installed successfully');
          } else {
            console.error('[E2E] Step 2: Surge XT installation failed');
          }
        } else {
          console.log('[E2E] Step 2: Surge XT already installed, skipping');
        }

        // Step 3: Presets already installed above (the legacy engine preset section)
        console.log('[E2E] Step 3: Presets already installed');

        // Step 4: Mark wizard as complete
        store.set('setupComplete', true);
        store.set('wizardStarted', true);
        console.log('[E2E] Step 4: Setup wizard marked as complete');

        console.log('[E2E] AUTO_COMPLETE_WIZARD finished successfully');
      } catch (wizardError) {
        console.error('[E2E] AUTO_COMPLETE_WIZARD error:', wizardError);
        // Don't fail app startup — the E2E test script will detect failures via /smoke
      }
    }

    app.on('activate', async () => {
      if (isQuitting || startupBoundary.failed) return;
      // macOS dock reactivation. Prefer re-showing the existing (hidden) window —
      // createWindow() re-runs process-global init (protocol + IPC handler
      // registration) and must not run a second time. Only create a fresh window
      // if none exists (e.g. it was genuinely destroyed on a non-macOS platform).
      if (shouldReuseExistingWindow(mainWindow)) {
        leaveServerMode();
        mainWindow!.show();
        mainWindow!.focus();
      } else if (BrowserWindow.getAllWindows().length === 0) {
        await createWindow();
      }
    });
  })).catch(error => startupBoundary.fail(error));

// Quit when all windows are closed
// Log app events
// 'child-process-gone' replaced the removed 'gpu-process-crashed' event (it covers the GPU and utility processes).
app.on('child-process-gone', (event, details) => {
  crashLogger.log('error', `Child process gone (${details.type})`, details);
});

app.on('render-process-gone', (event, webContents, details) => {
  crashLogger.log('error', 'Renderer process gone', details);
});

app.on('window-all-closed', () => {
  crashLogger.log('info', 'All windows closed');
  // On macOS, keep app running unless explicitly quit
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// Track if we're already cleaning up to avoid infinite loop
let isCleaningUp = false;
let restartCommitted = false;
/** `sas quit --discard-unsaved`: the person has said already that the changes that could not be saved may go. */
let quitWithoutUnsaved = false;
const requestRestart = makeRestartRequest(() => prepareExit(true), () => {
  // The quit sequence has already closed the project and services. Allow the
  // final native quit to close the window without re-entering that sequence.
  try {
    app.relaunch();
    restartCommitted = true;
    app.quit();
  } catch (error) {
    crashLogger.log('error', 'Relaunch failed after shutdown', error);
    app.exit(1);
  }
});

// Clean up on quit - use 'before-quit' to ensure we can block quit until cleanup is done
app.on('before-quit', (event) => {
  if (restartCommitted) return;
  event.preventDefault();
  void prepareExit().then(approved => {
    if (approved) finishOrdinaryExit();
  }).catch(error => crashLogger.log('error', 'Quit failed', error));
});

async function prepareExit(restarting = false): Promise<boolean> {
  if (startupBoundary.failed || isCleaningUp || (!systemEnd.ending() && holdRecordingClose())) return false;
  let releaseRecording = reserveQuit?.();
  if (reserveQuit && !releaseRecording && !systemEnd.ending()) return false;
  isCleaningUp = true;
  isQuitting = true;
  startupRecovery?.hidden();

  crashLogger.log('info', 'Application shutting down...');
  console.log('[Main] Application shutting down, cleaning up child processes...');
  trackSessionEnd();

  // Perform cleanup then actually quit. S-244: the steps live in quit-sequence.ts, in a pinned
  // order — the DB closes LAST (database.ts no longer closes it from its own before-quit listener,
  // which ran before every awaited step here: the quit capture never worked, and a cancelled quit
  // left the app running with no DB).
  return (async () => {
    await storeBeforeQuit(ipcMain, mainWindow?.webContents);
    // S-550 (G9, R2-S1): a copy being made stops first, bounded (worker <= 3 s, its child SIGTERM then SIGKILL after
    // 5 s); a failure is logged and never aborts or reorders the quit steps below.
    try {
      const { abortConvertRunForQuit } = await import('./services/convert/convert-run');
      await abortConvertRunForQuit();
    } catch (err: unknown) {
      console.warn('[Main] copy converter quit step:', err instanceof Error ? err.message : String(err));
    }
    const { runQuitSequenceWithReport } = await import('./services/quit-sequence');
    const { isEngineSaveSuppressed } = await import('./services/engine-save-guard');
    let ownedEngineProcesses: ProcRow[] = [];
    let servicesClean = true;
    let withoutUnsaved = false;
    const { outcome, canRestart } = await runQuitSequenceWithReport({
      // Save-changes prompt (user quit). FIRST, so Cancel aborts the quit entirely. This governs the
      // portable `.sas` the user backs up; the engine working-file save below is the local safety net.
      promptSaveIfDirty: async (): Promise<string> => {
        if (systemEnd.ending()) return 'skipped';
        const { promptSaveIfDirty } = await import('./services/save-prompt-service');
        if (quitWithoutUnsaved) { withoutUnsaved = true; return 'discarded'; }
        // Save As in the question needs what the quit holds: it is taken again before anything closes.
        releaseRecording?.();
        const answer = await promptSaveIfDirty(mainWindow, restarting ? 'restart' : 'quit');
        releaseRecording = reserveQuit?.();
        if (reserveQuit && !releaseRecording && !systemEnd.ending()) return 'cancelled';
        withoutUnsaved = answer === 'discarded';
        return answer;
      },
      // Close every native plugin/FX editor window now the quit is certain (S-046, D-031). Bounded.
      closePluginEditors: async (): Promise<void> => {
        const { closeAllPluginEditorsBounded, CLOSE_EDITORS_QUIT_BOUND_MS } = await import('./services/plugin-editor-lifecycle');
        await closeAllPluginEditorsBounded('quit', CLOSE_EDITORS_QUIT_BOUND_MS);
      },
      // Flush any pending debounced save so the latest state is persisted before the engine stops.
      flushPendingSave: async (): Promise<void> => {
        const { flushProjectSaveForQuit } = await import('./services/debounced-project-save');
        const { projectBindingService } = await import('../music-engine/services/project-binding-service');
        await flushProjectSaveForQuit(() => projectBindingService.getCurrentProject() !== null);
      },
      // D-089 phase 1: the upload process goes with the app (it also exits when its parent does).
      disposeUploader: async (): Promise<void> => {
        try {
          const { sharedBlobUploader } = await import('./services/arranger/sync/blob-uploader');
          sharedBlobUploader().dispose();
        } catch {
          /* never started */
        }
      },
      // Last load degraded → quitting must not overwrite the preserved working file.
      isSaveSuppressed: (): boolean => isEngineSaveSuppressed(),
      engineSave: async (): Promise<{ ok: boolean; error?: string }> => {
        const { getSharedEngine } = await import('../audio-engine/engine-client');
        const engine = await getSharedEngine();
        // S-289: the real verdict (a failed write is a RESULT { success: false }), so the quit log is true.
        const { engineSaveVerdict } = await import('./services/engine-save-verdict');
        const verdict = engineSaveVerdict(await engine.projectSave());
        return verdict.ok ? { ok: true } : { ok: false, error: `${verdict.errorCode}: ${verdict.message}` };
      },
      // Stop audio engine. S-175: snapshot OUR engine tree first (by PID), so the cleanup touches only it.
      stopEngine: async (): Promise<void> => {
        try {
          const { getAudioEngineManager } = await import('./services/audio-engine-manager');
          const audioEngineManager = getAudioEngineManager();
          ownedEngineProcesses = audioEngineManager.snapshotOwnedProcesses();
          console.log('[Main] Stopping audio engine...');
          await audioEngineManager.stop();
          console.log('[Main] Audio engine stopped');
        } catch (audioEngineError) {
          servicesClean = false;
          console.error('[Main] Error stopping audio engine:', audioEngineError);
        }
        if (ownedEngineProcesses.length === 0) return;
        // Belt and suspenders: whatever of OUR engine tree outlived the stop (same PID, same command line).
        try {
          const { killOwnedSurvivors } = await import('./services/engine-process-cleanup');
          const killed = killOwnedSurvivors(ownedEngineProcesses);
          if (killed.length > 0) console.log(`[Main] Killed ${killed.length} leftover process(es) of our audio engine`);
        } catch {
          // Ignore errors - the processes may be gone
        }
      },
      stopServices: async (): Promise<void> => {
        try {
          if (connectionManager) {
            connectionManager.destroy();
          }
        } catch (error) {
          servicesClean = false;
          crashLogger.logError(error as Error, 'Cleanup on quit');
        }
        // Stop the native MCP server cleanly so its discovery file is removed.
        try {
          const mcpServer = (globalThis as Record<string, unknown>).__sasNativeMcpServer as
            | { stop: () => Promise<void> }
            | undefined;
          if (mcpServer && typeof mcpServer.stop === 'function') {
            await mcpServer.stop();
          }
        } catch (mcpErr) {
          servicesClean = false;
          console.warn('[Main] Native MCP server stop failed on quit:', mcpErr);
        }
      },
      closeDatabase: async (): Promise<void> => {
        // S-591C: the retired music DB is never opened (D-672), so there is nothing of it to close.
        // S-483: the library index (only opened in core mode; nothing is created here).
        const { closeLibraryIndex } = await import('./library/library-index');
        closeLibraryIndex();
      },
      // S-483 (doc 12 §2.2 Quit): a core project closes (the core commits) instead of prompt + capture + save.
      // S-483 (doc 12 §2.2 Quit, §8.1; re-read S-G): a core project (or a core transition in flight) quits through
      // coreQuitDeps: no further open / rollback step, then at most 15 s for the wait plus the 10 s close.
      isCoreProject: (): boolean => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { coreQuitDeps } = require('./services/core-project-session') as typeof import('./services/core-project-session');
        return coreQuitDeps().isCoreProject();
      },
      closeCoreProject: async (): Promise<{ success: boolean; saved?: boolean; acknowledged?: true; error?: string }> => {
        const { coreQuitDeps } = await import('./services/core-project-session');
        const { getCurrentCoreProject } = await import('./services/core-project-state');
        const name = getCurrentCoreProject()?.name;
        const closed = await coreQuitDeps().closeCoreProject();
        if (name !== undefined && closed.saved !== true && !closed.acknowledged && !withoutUnsaved) {
          try {
            const { noteQuitWithoutLastSave } = await import('./services/last-save-note');
            const { lastCoreProjectClose } = await import('./services/core-project-session');
            // Only a refused save says that the changes are kept in the project's log.
            noteQuitWithoutLastSave(store, name, closed.saved !== false || lastCoreProjectClose()?.refused !== true);
          } catch (err) {
            console.warn('[Main] The note about the missing last save could not be kept:', err);
          }
        }
        return closed;
      },
    });
    if (outcome === 'cancelled') {
      releaseRecording?.();
      isQuitting = false;
      isCleaningUp = false;
      quitWithoutUnsaved = false;
      void startupRecovery?.quitCancelled();
      return false;
    }
    if (restarting && (!canRestart || !servicesClean)) {
      // The session is already torn down. Do not turn this into a cancelled quit.
      try {
        dialog.showErrorBox('Lab could not restart', 'Lab could not confirm that all changes were saved and shutdown completed. Check your project when you reopen Lab.');
      } finally { finishOrdinaryExit(); }
      return false;
    }
    return true;
  })();
}

function finishOrdinaryExit(): void {
  console.log('[Main] Cleanup complete, exiting...');
  app.exit(0);
}
