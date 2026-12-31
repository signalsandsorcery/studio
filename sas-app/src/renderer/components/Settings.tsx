import React, { useState, useEffect, useCallback, useRef } from 'react';
import { ConfirmDialog } from '@signalsandsorcery/plugin-sdk';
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
import { OpenSourceNoticesSection } from './Settings/OpenSourceNoticesSection';
import FileLocationsSection from './FileLocationsSection';
import { PreviewLimitationsSection } from './PreviewLimitationsSection';
import { ToolPortNotice, useToolPort } from './ToolPortNotice';
import { PREVIEW_SETTINGS_SECTION } from '../../shared/preview/preview-limitations';
import packageJson from '../../../package.json';
import { APP_DISPLAY_NAME } from '../../shared/constants/app-display-name';
import { isBrowserShimActive } from '../services/browserModeAuth';
import { plainError } from '../../shared/plain-error';
import { isComposingKey } from '../services/edit-command-router';
import { ArcaneMonogram } from './ArcaneIcons';

interface SettingsProps {
  isOpen: boolean;
  onClose: () => void;
  initialSection?: string;
}

/** How long the quiet "Saved" cue stays after a change is stored. */
const SAVED_CUE_MS = 2000;

/**
 * Every setting is stored the moment it changes, so there is no Save button. The sections below save through their
 * own IPC on change; the log switch here says so with a quiet "Saved" cue in the footer.
 */
const Settings: React.FC<SettingsProps> = ({ isOpen, onClose, initialSection }) => {
  const isBrowserMode = typeof window !== 'undefined' && isBrowserShimActive(window.electronAPI);
  const [loggingEnabled, setLoggingEnabled] = useState(true);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [logPath, setLogPath] = useState<string>('');
  const [askingToClear, setAskingToClear] = useState(false);
  const askingToClearRef = useRef(askingToClear);
  askingToClearRef.current = askingToClear;
  const [saveCue, setSaveCue] = useState<{ kind: 'saved' } | { kind: 'error'; message: string } | null>(null);
  const cueTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const dispatch = useAppDispatch();
  const toolPort = useToolPort(isOpen);
  const { clerkUser, profileCheckFailure } = useAppSelector((state) => state.auth);

  const handleLogout = async () => {
    try {
      await dispatch(logoutFromClerk()).unwrap();
      console.log('Logged out successfully');
    } catch (error) {
      console.error('Logout failed:', error);
    }
  };

  const loadSettings = useCallback(async () => {
    setLoggingEnabled(await window.electronAPI.logging.isEnabled());
    setLogPath(await window.electronAPI.logging.getPath());
  }, []);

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

  /** The log file starts or stops at once; the app keeps the choice for the next launch. */
  const switchLogging = async (on: boolean): Promise<void> => {
    setLoggingEnabled(on);
    try {
      if (on) await window.electronAPI.logging.enable();
      else await window.electronAPI.logging.disable();
      showCue({ kind: 'saved' });
    } catch (error) {
      showCue({ kind: 'error', message: plainError(error) });
    }
  };

  const clearLog = async (): Promise<void> => {
    setAskingToClear(false);
    try {
      await window.electronAPI.logging.clear();
      showCue({ kind: 'saved' });
    } catch (error) {
      showCue({ kind: 'error', message: plainError(error) });
    }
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
      if (isComposingKey(event)) return;
      if (
        event.key === 'Escape' ||
        event.key === 'Esc' ||
        event.code === 'Escape' ||
        event.keyCode === 27
      ) {
        event.preventDefault();
        event.stopPropagation();
        // This window hears the key first: it closes the question, not everything.
        if (askingToClearRef.current) setAskingToClear(false);
        else onCloseRef.current();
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
      className="fixed inset-0 sas-modal-backdrop flex items-center justify-center z-50 p-3 sm:p-4 outline-none"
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
      <div className="sas-modal-frame rounded-2xl sm:rounded-lg max-w-lg w-full mx-1 sm:mx-4 max-h-[88dvh] flex flex-col overflow-hidden">
        <div className="px-5 sm:px-6 py-4 border-b border-sas-border/80 flex-shrink-0">
          <div className="flex items-center justify-between">
            <div>
              <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-sas-brass mb-0.5">
                ✦ Studio Configuration
              </div>
              <h2 className="text-xl font-display tracking-wide text-sas-text">Settings</h2>
            </div>
            <button
              onClick={handleClose}
              className="w-8 h-8 flex items-center justify-center rounded text-sas-muted hover:text-sas-text hover:bg-sas-panel-alt transition-colors"
              aria-label="Close"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        </div>

        <div className="px-5 sm:px-6 py-4 space-y-3 overflow-y-auto flex-1">
          {/* Account Section */}
          {clerkUser && (
            <CollapsibleSection title="Account" defaultOpen={false}>
              <div className="space-y-3">
                <div>
                  <label className="block text-[11px] font-mono uppercase tracking-wider text-sas-muted mb-1">Email</label>
                  <div className="px-3 py-2 bg-sas-panel border border-sas-border rounded text-xs sm:text-sm text-sas-text font-mono truncate">
                    {clerkUser.email || 'No email'}
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] font-mono uppercase tracking-wider text-sas-muted mb-1">Plan</label>
                    <div className="px-3 py-2 bg-sas-panel border border-sas-border rounded text-xs sm:text-sm">
                      <span className={`font-mono font-semibold ${clerkUser.plan === 'paid' ? 'text-sas-accent' : 'text-sas-brass'}`}>
                        {clerkUser.plan.toUpperCase()}
                      </span>
                    </div>
                  </div>
                  <div>
                    <label className="block text-[11px] font-mono uppercase tracking-wider text-sas-muted mb-1">Status</label>
                    <div className="px-3 py-2 bg-sas-panel border border-sas-border rounded text-xs sm:text-sm text-sas-text font-mono">
                      {clerkUser.status}
                    </div>
                  </div>
                </div>
                {clerkUser.plan === 'free' ? (
                  <button
                    onClick={() => window.electronAPI.shell.openExternal('https://accounts.signalsandsorceryapi.com/user')}
                    className="w-full mt-2 px-4 py-2.5 bg-sas-accent hover:bg-sas-accent-hover text-sas-bg rounded font-mono font-semibold uppercase tracking-wider transition-colors text-xs"
                  >
                    ✦ Upgrade to Paid
                  </button>
                ) : (
                  <button
                    onClick={() => window.electronAPI.shell.openExternal('https://accounts.signalsandsorceryapi.com/user')}
                    className="w-full mt-2 px-4 py-2 bg-sas-panel border border-sas-border hover:border-sas-accent text-sas-text rounded transition-colors text-xs font-mono"
                  >
                    Manage Billing
                  </button>
                )}
                <button
                  onClick={handleLogout}
                  className="w-full px-4 py-2 bg-sas-danger/15 border border-sas-danger/50 hover:bg-sas-danger hover:text-sas-bg text-sas-danger rounded transition-colors text-xs font-mono"
                >
                  Logout
                </button>
              </div>
            </CollapsibleSection>
          )}

          {/* Token Usage Section */}
          <CollapsibleSection title="AI Token Usage" defaultOpen={false}>
            <TokenUsageDisplay signedIn={Boolean(clerkUser) || profileCheckFailure !== 'no_token'} />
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
                  <p className="text-xs text-sas-muted mb-3">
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

          {/* The app's log file: a browser has none. */}
          {!isBrowserMode && (
            <CollapsibleSection title="General Settings" defaultOpen={false}>
              <div>
                <label className="flex items-center justify-between gap-3 cursor-pointer">
                  <div>
                    <span className="text-sm font-medium text-sas-text">
                      Enable Application Logs
                    </span>
                    <p className="text-xs text-sas-muted mt-1">
                      Save detailed logs to file for troubleshooting
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    checked={loggingEnabled}
                    onChange={(e) => void switchLogging(e.target.checked)}
                  />
                </label>

                {loggingEnabled && logPath && (
                  <div className="mt-3 p-3 bg-sas-panel border border-sas-border rounded">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex-1 min-w-0">
                        <p className="text-xs font-medium text-sas-text mb-1">Log File Location:</p>
                        <p className="text-xs text-sas-muted font-mono break-all">{logPath}</p>
                      </div>
                      <button
                        type="button"
                        onClick={() => window.electronAPI.logging.openFolder()}
                        className="ml-2 px-2.5 py-1 text-xs font-medium text-sas-bg bg-sas-accent rounded hover:bg-sas-accent-hover whitespace-nowrap transition-colors"
                      >
                        Open Folder
                      </button>
                      <button
                        type="button"
                        onClick={() => setAskingToClear(true)}
                        className="px-2.5 py-1 text-xs font-medium text-sas-muted hover:text-sas-text bg-sas-panel-alt border border-sas-border rounded whitespace-nowrap transition-colors"
                        data-testid="settings-clear-log"
                      >
                        Clear
                      </button>
                    </div>
                    <ConfirmDialog
                      open={askingToClear}
                      title="Clear the log?"
                      message="Everything written in the log so far is deleted. Keep it if you still want to report a problem."
                      confirmLabel="Clear"
                      onConfirm={() => void clearLog()}
                      onCancel={() => setAskingToClear(false)}
                      testIdPrefix="clear-log"
                    />
                  </div>
                )}
              </div>
            </CollapsibleSection>
          )}

          {/* Plugin Manager Section */}
          <CollapsibleSection title="Manage Plugins" defaultOpen={false} forceOpen={initialSection === 'Manage Plugins'}>
            <PluginManagerPanel />
          </CollapsibleSection>

          {/* AI Agent Workflows Section (desktop local MCP server only) */}
          {!isBrowserMode && (
            <CollapsibleSection title="AI Agent Workflows" defaultOpen={false} forceOpen={initialSection === 'AI Agent Workflows'}>
              <div className="space-y-3">
                <p className="text-xs text-sas-muted">
                  {APP_DISPLAY_NAME} can be controlled by external AI coding agents like <strong className="text-sas-text">Claude Code</strong>, <strong className="text-sas-text">Cursor</strong>, or any MCP-compatible tool.
                </p>
                <ToolPortNotice notice={toolPort.notice} />
                <div className="p-3 bg-sas-panel border border-sas-border rounded">
                  <p className="text-xs font-medium text-sas-text mb-2">How it works:</p>
                  <ol className="text-xs text-sas-muted space-y-1.5 list-decimal list-inside">
                    <li>The app automatically starts a native MCP server on <span className="font-mono text-sas-accent">port {toolPort.port}</span></li>
                    <li>A discovery file is written to <span className="font-mono text-sas-text">{window.electronAPI?.setup?.mcpDiscoveryFileHint ?? '~/.signals-and-sorcery/mcp.json'}</span></li>
                    <li>Your AI agent connects to the SSE endpoint and can execute music production workflows</li>
                  </ol>
                </div>
                <div className="p-3 bg-sas-panel border border-sas-border rounded">
                  <p className="text-xs font-medium text-sas-text mb-2">Claude Code</p>
                  <p className="text-xs text-sas-muted mb-1">Run this in your terminal (not inside Claude Code):</p>
                  <p className="text-xs font-mono text-sas-accent bg-sas-bg border border-sas-border/80 p-2 rounded mb-1 break-all">
                    claude mcp add signals-and-sorcery -t sse -- http://localhost:{toolPort.port}/sse
                  </p>
                  <p className="text-xs text-sas-muted mb-3">Then start a new Claude Code session.</p>
                  <p className="text-xs font-medium text-sas-text mb-2">Other MCP-compatible agents</p>
                  <p className="text-xs text-sas-muted mb-1">Add this SSE endpoint to your agent{"'"}s MCP server configuration:</p>
                  <p className="text-xs font-mono text-sas-accent bg-sas-bg border border-sas-border/80 p-2 rounded mb-1 break-all">
                    http://localhost:{toolPort.port}/sse
                  </p>
                  <p className="text-xs text-sas-muted">A discovery file is also written to <span className="font-mono text-sas-text">{window.electronAPI?.setup?.mcpDiscoveryFileHint ?? '~/.signals-and-sorcery/mcp.json'}</span> if your agent supports auto-discovery.</p>
                </div>
                <p className="text-xs text-sas-muted">
                  Check the <strong className="text-sas-text">AI Agent Bridge</strong> status in the connection panel to see if an agent is connected.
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
          <CollapsibleSection title="About" defaultOpen={false} forceOpen={initialSection === 'About'}>
            <div className="space-y-3">
              <div className="flex items-center gap-3">
                <ArcaneMonogram size={40} />
                <div>
                  <h3 className="text-sm font-display tracking-wide text-sas-text mb-0.5">{APP_DISPLAY_NAME}</h3>
                  <p className="text-xs text-sas-muted">Interactive &amp; Generative Music Workstation</p>
                </div>
              </div>

              <div className="flex items-center justify-between py-2 border-t border-sas-border/70">
                <span className="text-xs text-sas-muted">Version</span>
                <span className="text-xs font-mono text-sas-brass">v{packageJson.version}</span>
              </div>

              <div className="pt-2 border-t border-sas-border/70 space-y-2">
                <p className="text-xs text-sas-muted mb-1">Legal</p>
                <div className="flex flex-col space-y-1.5">
                  <button
                    type="button"
                    onClick={() => window.electronAPI.shell.openExternal('https://signalsandsorcery.com/privacy-policy/')}
                    className="text-xs text-left text-sas-accent hover:text-sas-accent-hover hover:underline transition-colors"
                  >
                    Privacy Policy
                  </button>
                  <button
                    type="button"
                    onClick={() => window.electronAPI.shell.openExternal('https://signalsandsorcery.com/terms-of-service/')}
                    className="text-xs text-left text-sas-accent hover:text-sas-accent-hover hover:underline transition-colors"
                  >
                    Terms of Service
                  </button>
                </div>
              </div>

              <OpenSourceNoticesSection
                onOpenUrl={(url) => {
                  void window.electronAPI.shell.openExternal(url);
                }}
              />
            </div>
          </CollapsibleSection>

        </div>

        <div className="px-5 sm:px-6 py-3.5 border-t border-sas-border/80 bg-sas-bg/50 flex items-center justify-between space-x-3 flex-shrink-0">
          {/* S-560: settings save as they change; this cue is the only sign of it (no Save button). */}
          <span
            className={`text-xs font-mono ${saveCue?.kind === 'error' ? 'text-sas-danger' : 'text-sas-accent'}`}
            role="status"
            aria-live="polite"
            data-testid="settings-save-cue"
          >
            {saveCue?.kind === 'saved' ? 'Saved' : saveCue?.kind === 'error' ? `Could not save: ${saveCue.message}` : ''}
          </span>
          <button
            onClick={handleClose}
            className="px-4 py-1.5 text-xs font-mono font-medium uppercase tracking-wider text-sas-text bg-sas-panel-alt border border-sas-border hover:border-sas-accent hover:text-sas-accent rounded transition-colors"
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