import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useAppSelector, useAppDispatch } from '../store/hooks';
import { logoutFromClerk } from '../store/slices/authSlice';
import CollapsibleSection from './CollapsibleSection';
import { TokenUsageDisplay } from './TokenUsageDisplay';
import { AudioRoutingPanel } from './AudioRoutingPanel';
import { WebMicrophoneSettings } from './WebMicrophoneSettings';
import { PluginManagerPanel } from './PluginManagerPanel';
import { CliIntegrationSection } from './Settings/CliIntegrationSection';
import { TrackSyncPanel } from './Settings/TrackSyncPanel';
import { SampleLibrarySection } from './Settings/SampleLibrarySection';
import { DiagnosticsSection } from './Settings/DiagnosticsSection';
import FileLocationsSection from './FileLocationsSection';
import { PreviewLimitationsSection } from './PreviewLimitationsSection';
import { PREVIEW_SETTINGS_SECTION } from '../../shared/preview/preview-limitations';
import { featureFlags } from '../utils/feature-flags';
import packageJson from '../../../package.json';
import { APP_DISPLAY_NAME } from '../../shared/constants/app-display-name';
import { isBrowserShimActive } from '../services/browserModeAuth';

interface SettingsProps {
  isOpen: boolean;
  onClose: () => void;
  initialSection?: string;
}

interface AppSettings {
  enableConversationTracking: boolean;
  loggingEnabled: boolean;
}

// #591: the "Legacy Preset Directory" field is gone (nothing read it); a value stored by an earlier version stays in
// the stored object, untouched and ignored.
const DEFAULT_SETTINGS: AppSettings = {
  enableConversationTracking: true,  // Default to enabled
  loggingEnabled: true  // Default to enabled
};

/** S-560: how long the quiet "Saved" cue stays after a change is stored. */
const SAVED_CUE_MS = 2000;

/**
 * Settings (S-560, Steve: "settings seem to save automatically, there for the save settings button seems useless"):
 * every setting is stored the moment it changes, so there is no Save button. The sections below save through their
 * own IPC on change; the General Settings fields here are stored the same way by {@link persistAppSettings}, and a
 * quiet "Saved" cue in the footer says so.
 */
const Settings: React.FC<SettingsProps> = ({ isOpen, onClose, initialSection }) => {
  const isBrowserMode = typeof window !== 'undefined' && isBrowserShimActive(window.electronAPI);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const settingsRef = useRef<AppSettings>(DEFAULT_SETTINGS);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [logPath, setLogPath] = useState<string>('');
  const [saveCue, setSaveCue] = useState<{ kind: 'saved' } | { kind: 'error'; message: string } | null>(null);
  const cueTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const dispatch = useAppDispatch();
  const { clerkUser } = useAppSelector((state) => state.auth);

  const handleLogout = async () => {
    try {
      await dispatch(logoutFromClerk()).unwrap();
      console.log('Logged out successfully');
    } catch (error) {
      console.error('Logout failed:', error);
    }
  };

  const applySettings = (next: AppSettings): void => {
    settingsRef.current = next;
    setSettings(next);
  };

  const loadSettings = useCallback(async () => {
    // Get logging enabled state
    const loggingEnabled = await window.electronAPI.logging.isEnabled();

    // Get log path
    const currentLogPath = await window.electronAPI.logging.getPath();
    setLogPath(currentLogPath);

    const stored = await window.electronAPI.store.get('appSettings');
    if (stored) {
      applySettings({ ...DEFAULT_SETTINGS, ...stored, loggingEnabled }); // whether the log runs, however it was switched

      // Sync feature flag with settings
      featureFlags.setFlags({
        layeredArchitecture: true,  // Always use layered architecture
        conversationTracking: stored.enableConversationTracking !== false
      });
    } else {
      applySettings({ ...DEFAULT_SETTINGS, loggingEnabled });
    }
  }, []); // No dependencies needed

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  useEffect(() => (): void => {
    if (cueTimer.current) clearTimeout(cueTimer.current);
  }, []);

  const showCue = (cue: { kind: 'saved' } | { kind: 'error'; message: string }): void => {
    if (cueTimer.current) clearTimeout(cueTimer.current);
    setSaveCue(cue);
    // An error stays until the next change; "Saved" fades on its own.
    cueTimer.current = cue.kind === 'saved' ? setTimeout(() => setSaveCue(null), SAVED_CUE_MS) : null;
  };

  /** S-560: store a General Settings change at once (what the removed Save button did, for that one field). */
  const persistAppSettings = async (next: AppSettings, changed: keyof AppSettings): Promise<void> => {
    try {
      await window.electronAPI.store.set('appSettings', next);
      if (changed === 'enableConversationTracking') {
        featureFlags.setFlags({
          layeredArchitecture: true,  // Always use layered architecture
          conversationTracking: next.enableConversationTracking
        });
      }
      if (changed === 'loggingEnabled') {
        if (next.loggingEnabled) {
          await window.electronAPI.logging.enable();
        } else {
          await window.electronAPI.logging.disable();
        }
      }
      showCue({ kind: 'saved' });
    } catch (error) {
      showCue({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  };

  const handleChange = <K extends keyof AppSettings>(key: K, value: AppSettings[K]): void => {
    const next = { ...settingsRef.current, [key]: value };
    applySettings(next);
    void persistAppSettings(next, key);
  };

  const handleClose = (): void => {
    onClose();
  };

  useEffect(() => {
    if (!isOpen) return;
    // Move focus into the dialog on open so keyboard/AT events originate inside
    // the modal instead of remaining on the triggering toolbar button.
    dialogRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        event.key === 'Escape' ||
        event.key === 'Esc' ||
        event.code === 'Escape' ||
        event.keyCode === 27
      ) {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [isOpen]);

  if (!isOpen) return null;

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 outline-none"
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
      onKeyDown={(e) => {
        if (
          e.key === 'Escape' ||
          e.key === 'Esc' ||
          e.nativeEvent.code === 'Escape' ||
          e.keyCode === 27
        ) {
          e.preventDefault();
          e.stopPropagation();
          handleClose();
        }
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div className="bg-dark-surface rounded-lg shadow-xl max-w-md w-full mx-4 border border-gray-800 max-h-[90vh] flex flex-col">
        <div className="p-6 border-b border-gray-800 flex-shrink-0">
          <div className="flex items-center justify-between">
            <h2 className="text-xl font-semibold text-gray-100 font-display">Settings</h2>
            <button
              onClick={handleClose}
              className="text-gray-400 hover:text-gray-200 transition-colors"
              aria-label="Close"
            >
              <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        </div>

        <div className="p-6 space-y-6 overflow-y-auto flex-1">
          {/* Account Section */}
          {clerkUser && (
            <CollapsibleSection title="Account" defaultOpen={false}>
              <div className="space-y-4">
                <div>
                  <label className="block text-sm font-medium text-gray-300 mb-1">Email</label>
                  <div className="px-3 py-2 bg-dark-bg border border-gray-700 rounded text-sm text-gray-100">
                    {clerkUser.email || 'No email'}
                  </div>
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-300 mb-1">Plan</label>
                  <div className="px-3 py-2 bg-dark-bg border border-gray-700 rounded text-sm">
                    <span className={`font-medium ${clerkUser.plan === 'paid' ? 'text-primary' : 'text-gray-400'}`}>
                      {clerkUser.plan.toUpperCase()}
                    </span>
                  </div>
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-300 mb-1">Status</label>
                  <div className="px-3 py-2 bg-dark-bg border border-gray-700 rounded text-sm text-gray-100">
                    {clerkUser.status}
                  </div>
                </div>
                {clerkUser.plan === 'free' ? (
                  <button
                    onClick={() => window.electronAPI.shell.openExternal('https://accounts.signalsandsorceryapi.com/user')}
                    className="w-full mt-4 px-4 py-2 bg-gradient-to-r from-purple-500 to-pink-500 hover:opacity-90 text-white rounded transition-colors text-sm font-medium"
                  >
                    Upgrade to Paid
                  </button>
                ) : (
                  <button
                    onClick={() => window.electronAPI.shell.openExternal('https://accounts.signalsandsorceryapi.com/user')}
                    className="w-full mt-4 px-4 py-2 bg-dark-bg border border-gray-700 hover:bg-gray-800 text-gray-100 rounded transition-colors text-sm font-medium"
                  >
                    Manage Billing
                  </button>
                )}
                <button
                  onClick={handleLogout}
                  className="w-full mt-2 px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded transition-colors text-sm font-medium"
                >
                  Logout
                </button>
              </div>
            </CollapsibleSection>
          )}

          {/* Token Usage Section */}
          <CollapsibleSection title="AI Token Usage" defaultOpen={false}>
            <TokenUsageDisplay />
          </CollapsibleSection>

          {!isBrowserMode && (
            <>
              {/* Developer Tools Section */}
              <CollapsibleSection title="Developer Tools — sas CLI" defaultOpen={false}>
                <CliIntegrationSection />
              </CollapsibleSection>

              {/* Diagnostics — S-484: the engine core's diagnostic log + "Save diagnostics bundle…" */}
              <CollapsibleSection title="Diagnostics" defaultOpen={false}>
                <DiagnosticsSection />
              </CollapsibleSection>

              {/* Troubleshooting Section — engine↔UI track-sync recovery */}
              <CollapsibleSection
                title="Troubleshooting"
                defaultOpen={false}
                forceOpen={initialSection === 'Troubleshooting'}
              >
                <TrackSyncPanel />
              </CollapsibleSection>

              {/* Audio I/O Section */}
              <CollapsibleSection title="Audio In / Out" defaultOpen={false} forceOpen={initialSection === 'Audio In / Out'}>
                <div className="space-y-2">
                  <p className="text-xs text-gray-400 mb-3">
                    Output device and channels, input device (mic/recording), and recording latency
                  </p>
                  <AudioRoutingPanel />
                </div>
              </CollapsibleSection>
            </>
          )}

          {isBrowserMode && (
            <CollapsibleSection title="Audio In / Out" defaultOpen={false} forceOpen={initialSection === 'Audio In / Out'}>
              <WebMicrophoneSettings />
            </CollapsibleSection>
          )}

          {/* General Settings */}
          <CollapsibleSection title="General Settings" defaultOpen={false}>
            {/* Conversation Tracking */}
            <div>
              <label className="flex items-center justify-between">
                <div>
                  <span className="text-sm font-medium text-gray-100">
                    Enable Conversation Tracking
                  </span>
                  <p className="text-xs text-gray-400 mt-1">
                    Log conversations for analysis and debugging (includes the agent tool calls)
                  </p>
                </div>
                <input
                  type="checkbox"
                  checked={settings.enableConversationTracking}
                  onChange={(e) => handleChange('enableConversationTracking', e.target.checked)}
                  className="h-4 w-4 text-primary focus:ring-primary border-gray-700 rounded"
                />
              </label>
            </div>

            {/* Application Logging (desktop file logs only) */}
            {!isBrowserMode && (
              <div className="border-t border-gray-700 pt-4">
                <label className="flex items-center justify-between">
                  <div>
                    <span className="text-sm font-medium text-gray-100">
                      Enable Application Logs
                    </span>
                    <p className="text-xs text-gray-400 mt-1">
                      Save detailed logs to file for troubleshooting
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.loggingEnabled}
                    onChange={(e) => handleChange('loggingEnabled', e.target.checked)}
                    className="h-4 w-4 text-primary focus:ring-primary border-gray-700 rounded"
                  />
                </label>

                {settings.loggingEnabled && logPath && (
                  <div className="mt-3 p-3 bg-dark-bg border border-gray-700 rounded">
                    <div className="flex items-start justify-between">
                      <div className="flex-1 min-w-0">
                        <p className="text-xs font-medium text-gray-300 mb-1">Log File Location:</p>
                        <p className="text-xs text-gray-400 font-mono break-all">{logPath}</p>
                      </div>
                      <button
                        type="button"
                        onClick={() => window.electronAPI.logging.openFolder()}
                        className="ml-3 px-2 py-1 text-xs font-medium text-white bg-primary border border-transparent rounded hover:bg-primary-dark whitespace-nowrap"
                      >
                        Open Folder
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </CollapsibleSection>

          {/* Plugin Manager Section */}
          <CollapsibleSection title="Manage Plugins" defaultOpen={false} forceOpen={initialSection === 'Manage Plugins'}>
            <PluginManagerPanel />
          </CollapsibleSection>

          {/* AI Agent Workflows Section (desktop local MCP server only) */}
          {!isBrowserMode && (
            <CollapsibleSection title="AI Agent Workflows" defaultOpen={false} forceOpen={initialSection === 'AI Agent Workflows'}>
              <div className="space-y-3">
                <p className="text-xs text-gray-400">
                  {APP_DISPLAY_NAME} can be controlled by external AI coding agents like <strong className="text-gray-300">Claude Code</strong>, <strong className="text-gray-300">Cursor</strong>, or any MCP-compatible tool.
                </p>
                <div className="p-3 bg-dark-bg border border-gray-700 rounded">
                  <p className="text-xs font-medium text-gray-300 mb-2">How it works:</p>
                  <ol className="text-xs text-gray-400 space-y-1.5 list-decimal list-inside">
                    <li>The app automatically starts a native MCP server on <span className="font-mono text-gray-300">port 19100</span></li>
                    <li>A discovery file is written to <span className="font-mono text-gray-300">{window.electronAPI?.setup?.mcpDiscoveryFileHint ?? '~/.signals-and-sorcery/mcp.json'}</span></li>
                    <li>Your AI agent connects to the SSE endpoint and can execute music production workflows</li>
                  </ol>
                </div>
                <div className="p-3 bg-dark-bg border border-gray-700 rounded">
                  <p className="text-xs font-medium text-gray-300 mb-2">Claude Code</p>
                  <p className="text-xs text-gray-400 mb-1">Run this in your terminal (not inside Claude Code):</p>
                  <p className="text-xs font-mono text-gray-300 bg-black/30 p-2 rounded mb-1">
                    claude mcp add signals-and-sorcery -t sse -- http://localhost:19100/sse
                  </p>
                  <p className="text-xs text-gray-400 mb-3">Then start a new Claude Code session.</p>
                  <p className="text-xs font-medium text-gray-300 mb-2">Other MCP-compatible agents</p>
                  <p className="text-xs text-gray-400 mb-1">Add this SSE endpoint to your agent{"'"}s MCP server configuration:</p>
                  <p className="text-xs font-mono text-gray-300 bg-black/30 p-2 rounded mb-1">
                    http://localhost:19100/sse
                  </p>
                  <p className="text-xs text-gray-400">A discovery file is also written to <span className="font-mono text-gray-300">{window.electronAPI?.setup?.mcpDiscoveryFileHint ?? '~/.signals-and-sorcery/mcp.json'}</span> if your agent supports auto-discovery.</p>
                </div>
                <p className="text-xs text-gray-400">
                  Check the <strong className="text-gray-300">AI Agent Bridge</strong> status in the connection panel to see if an agent is connected.
                </p>
              </div>
            </CollapsibleSection>
          )}

          {/* Sample Library — import and manage the musician's own sample packs; on Desktop back them up too */}
          <CollapsibleSection title="Sample Library" defaultOpen={false} forceOpen={initialSection === 'Sample Library'}>
            <SampleLibrarySection />
          </CollapsibleSection>

          {/* File Locations Section — read-only paths (desktop filesystem only) */}
          {!isBrowserMode && (
            <CollapsibleSection title="File Locations" defaultOpen={false} forceOpen={initialSection === 'File Locations'}>
              <FileLocationsSection />
            </CollapsibleSection>
          )}

          {/* S-871 P12 (D-671): what the preview does not do yet (the Recorder's notice links here) */}
          <CollapsibleSection
            title={PREVIEW_SETTINGS_SECTION}
            defaultOpen={false}
            forceOpen={initialSection === PREVIEW_SETTINGS_SECTION}
          >
            <PreviewLimitationsSection />
          </CollapsibleSection>

          {/* About Section */}
          <CollapsibleSection title="About" defaultOpen={false}>
            <div className="space-y-3">
              <div>
                <h3 className="text-sm font-semibold text-gray-100 mb-1">{APP_DISPLAY_NAME}</h3>
                <p className="text-xs text-gray-400">AI-powered Generative Music Assistant</p>
              </div>

              <div className="flex items-center justify-between py-2 border-t border-gray-700">
                <span className="text-xs text-gray-400">Version</span>
                <span className="text-xs font-mono text-gray-300">v{packageJson.version}</span>
              </div>

              <div className="pt-2 border-t border-gray-700 space-y-2">
                <p className="text-xs text-gray-400 mb-1">Legal</p>
                <div className="flex flex-col space-y-1.5">
                  <button
                    type="button"
                    onClick={() => window.electronAPI.shell.openExternal('https://signalsandsorcery.com/privacy-policy/')}
                    className="text-xs text-left text-primary hover:text-primary-dark hover:underline transition-colors"
                  >
                    Privacy Policy
                  </button>
                  <button
                    type="button"
                    onClick={() => window.electronAPI.shell.openExternal('https://signalsandsorcery.com/terms-of-service/')}
                    className="text-xs text-left text-primary hover:text-primary-dark hover:underline transition-colors"
                  >
                    Terms of Service
                  </button>
                </div>
              </div>
            </div>
          </CollapsibleSection>

        </div>

        <div className="p-6 border-t border-gray-800 bg-dark-surface-light flex items-center justify-between space-x-3 flex-shrink-0">
          {/* S-560: settings save as they change; this cue is the only sign of it (no Save button). */}
          <span
            className={`text-xs ${saveCue?.kind === 'error' ? 'text-red-400' : 'text-gray-400'}`}
            role="status"
            aria-live="polite"
            data-testid="settings-save-cue"
          >
            {saveCue?.kind === 'saved' ? 'Saved' : saveCue?.kind === 'error' ? `Could not save: ${saveCue.message}` : ''}
          </span>
          <button
            onClick={handleClose}
            className="px-4 py-2 text-sm font-medium text-gray-300 bg-dark-surface border border-gray-700 rounded-md hover:bg-dark-surface-light"
            data-testid="settings-done"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};

export default Settings;