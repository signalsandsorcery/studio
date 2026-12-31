import React, { useEffect, useState, useRef } from 'react';
import { CheckCircle, AlertCircle, Download, Loader2, Play, RefreshCw, Info, ChevronRight, Copy, Check } from 'lucide-react';
import { useConnection } from '../contexts/ConnectionContext';
import { DownloadSampleLibraryButton } from './DownloadSampleLibraryButton';
import { ToolPortNotice, useToolPort } from './ToolPortNotice';
import { isBrowserShimActive } from '../services/browserModeAuth';
import { plainError } from '../../shared/plain-error';
import { BUILT_IN_SYNTH_LIBRARY } from '../../shared/constants/built-in-synth';

interface ConnectionStatusProps {
  onOpenAgentWorkflows?: () => void;
}

const ConnectionStatus: React.FC<ConnectionStatusProps> = ({ onOpenAgentWorkflows }) => {
  const {
    connectionStatus: status,
    surgeStatus,
    apiKeyStatus,
    presetsStatus,
    audioToolStatus,
    audioEngineStatus,
    sampleLibraryStatus,
    refreshAudioToolStatus,
    refreshAudioEngineStatus,
    refreshSampleLibraryStatus,
    installProgress,
    flashTrigger,
    isAllSystemsConnected,
    notReady
  } = useConnection();
  // A browser tab has no plug-ins, no installed parts and no port for an agent: it says nothing of them.
  const onWeb = isBrowserShimActive(window.electronAPI);
  // With the built-in synth, Surge XT is only for the songs that were made with it: its absence is no fault.
  const surgeOptional = presetsStatus.version === BUILT_IN_SYNTH_LIBRARY;
  const [showDetails, setShowDetails] = useState(false);
  const toolPort = useToolPort(showDetails);
  const [isFlashing, setIsFlashing] = useState(false);
  const [isReinstallingAudioTool, setIsReinstallingAudioTool] = useState(false);
  const [isRestartingAudioEngine, setIsRestartingAudioEngine] = useState(false);
  const [showAgentInstructions, setShowAgentInstructions] = useState(false);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  // Flash animation effect when triggered
  useEffect(() => {
    if (flashTrigger > 0) {
      setIsFlashing(true);
      const timer = setTimeout(() => setIsFlashing(false), 600);
      return () => clearTimeout(timer);
    }
  }, [flashTrigger]);

  // Handle click outside to close details
  useEffect(() => {
    // Handle click outside to close details
    const handleClickOutside = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setShowDetails(false);
      }
    };

    const handleCloseModals = () => {
      setShowDetails(false);
    };
    const handleEscapeKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setShowDetails(false);
      }
    };

    if (showDetails) {
      document.addEventListener('mousedown', handleClickOutside);
      window.addEventListener('closeModals', handleCloseModals);
      window.addEventListener('keydown', handleEscapeKey, true);
      return () => {
        document.removeEventListener('mousedown', handleClickOutside);
        window.removeEventListener('closeModals', handleCloseModals);
        window.removeEventListener('keydown', handleEscapeKey, true);
      };
    }
  }, [showDetails]);

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'connected': return 'bg-sas-jade';
      case 'connecting': return 'bg-yellow-500 animate-notice';
      case 'error': return 'bg-sas-danger';
      default: return 'bg-sas-muted';
    }
  };

  // Local system health checks — auth is intentionally excluded.
  // Auth is only needed for API calls (LLM generation), not local system readiness.
  // Auth status is still shown in the detail panel for informational purposes.
  const bridgeConnected = status.bridge === 'connected';
  const hasRequiredError = status.bridge === 'error' ||
                           audioEngineStatus.status === 'error';
  // The same rule the workstation's guards use (system-readiness.ts), plus the bridge: the pill never says
  // "All Systems Connected" while an action would be refused.
  const allConnected = bridgeConnected && isAllSystemsConnected;
  const hasError = hasRequiredError;
  // Something is missing and waiting will not fix it (for example the synth presets are not installed).
  const needsSetup = !hasError && notReady !== null && notReady !== undefined && !notReady.waiting;

  const fullStatusText = allConnected
    ? 'All Systems Connected'
    : hasError
      ? 'Connection Error'
      : needsSetup
        ? 'Setup Needed'
        : 'Connecting...';
  const compactStatusText = allConnected
    ? 'Connected'
    : hasError
      ? 'Error'
      : needsSetup
        ? 'Setup'
        : 'Connecting...';

  return (
    <div className="relative" ref={containerRef}>
      {/* Compact status indicator */}
      <button
        onClick={() => setShowDetails(!showDetails)}
        aria-label={fullStatusText}
        title={allConnected ? undefined : notReady?.reason}
        data-testid="connection-status-pill"
        className={`flex items-center space-x-1.5 sm:space-x-2 px-2 sm:px-3 py-1 rounded-sm text-xs font-mono whitespace-nowrap ${
          isFlashing ? 'bg-sas-danger text-sas-bg animate-pulse' :
          allConnected ? 'bg-sas-panel-alt border border-sas-jade/40 text-sas-jade' :
          hasError ? 'bg-sas-panel-alt border border-sas-danger/50 text-sas-danger' :
          'bg-sas-panel-alt border border-yellow-500/50 text-yellow-500'
        } hover:opacity-80 transition-all duration-200`}
      >
        <div className={`w-2 h-2 rounded-full shrink-0 ${
          allConnected ? getStatusColor('connected') :
          hasError ? getStatusColor('error') :
          getStatusColor('connecting')
        }`} />
        <span className="font-medium">
          {/* On a phone the green dot is enough; a word stands there only when something is wrong */}
          <span className={allConnected ? 'hidden' : 'sm:hidden'}>{compactStatusText}</span>
          <span className="hidden sm:inline">{fullStatusText}</span>
        </span>
        <svg
          className={`w-4 h-4 shrink-0 transition-transform ${showDetails ? 'rotate-180' : ''}`}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      {/* Detailed status panel */}
      {showDetails && (
        <div className="absolute top-full mt-2 right-0 w-80 max-w-[calc(100vw-1rem)] sas-modal-frame rounded-md z-50 font-mono">
          <div className="p-4">
            <h3 className="font-display text-sas-text text-sm tracking-wide mb-3 pb-2 border-b border-sas-border/80">Connection Status</h3>
            
            {/* Gateway Authentication Status */}
            <div className="mb-3 pb-3 border-b border-sas-border">
              <div className="flex items-center justify-between mb-1">
                <span className="text-xs font-medium text-sas-muted uppercase tracking-wide">{onWeb ? 'Account' : 'Gateway Auth'}</span>
                <div className="flex items-center space-x-2">
                  {apiKeyStatus === 'checking' ? (
                    <>
                      <Loader2 className="h-3 w-3 animate-spin text-sas-muted" />
                      <span className="text-xs text-sas-muted">Checking...</span>
                    </>
                  ) : apiKeyStatus === 'valid' ? (
                    <>
                      <CheckCircle className="h-3 w-3 text-sas-accent" />
                      <span className="text-xs text-sas-accent">{onWeb ? 'Signed in' : 'Authenticated'}</span>
                    </>
                  ) : onWeb ? (
                    <span className="text-xs text-sas-muted">Not signed in</span>
                  ) : apiKeyStatus === 'invalid' ? (
                    <>
                      <AlertCircle className="h-3 w-3 text-sas-danger" />
                      <span className="text-xs text-sas-danger">Not Authenticated</span>
                    </>
                  ) : (
                    <>
                      <AlertCircle className="h-3 w-3 text-yellow-500" />
                      <span className="text-xs text-yellow-500">Not Logged In</span>
                    </>
                  )}
                </div>
              </div>
              <div className="text-xs text-sas-muted">
                {onWeb
                  ? apiKeyStatus === 'valid' ? 'You can generate parts.' : 'Sign in, at the top right, to generate parts.'
                  : apiKeyStatus === 'valid'
                  ? 'LLM requests routed through gateway'
                  : apiKeyStatus === 'checking'
                  ? 'Verifying authentication...'
                  : 'Please log in via Settings to use the assistant'}
              </div>
              {!onWeb && apiKeyStatus === 'invalid' && (
                <div className="mt-2 p-2 bg-sas-danger/20 border border-sas-danger/50 rounded-sm text-sas-danger text-xs">
                  <strong>Authentication Required:</strong> Log in via Settings → Authentication to enable AI features
                </div>
              )}
            </div>

            {/* Surge XT Status */}
            {!onWeb && (
            <div className="mb-3">
              <div className="flex items-center justify-between mb-1">
                <span className="text-xs font-medium text-sas-muted uppercase tracking-wide">Surge XT</span>
                <div className="flex items-center space-x-2">
                  {surgeStatus.checking && !surgeStatus.installed ? (
                    <>
                      <Loader2 className="h-3 w-3 animate-spin text-sas-muted" />
                      <span className="text-xs text-sas-muted">Checking...</span>
                    </>
                  ) : surgeStatus.installing ? (
                    <>
                      <Loader2 className="h-3 w-3 animate-spin text-sas-accent" />
                      <span className="text-xs text-sas-accent">Installing...</span>
                    </>
                  ) : surgeStatus.installed ? (
                    surgeStatus.loadable ? (
                      <>
                        <CheckCircle className="h-3 w-3 text-sas-accent" />
                        <span className="text-xs text-sas-accent">Ready</span>
                      </>
                    ) : (
                      <>
                        <AlertCircle className="h-3 w-3 text-yellow-500" />
                        <span className="text-xs text-yellow-500">Needs Scan</span>
                      </>
                    )
                  ) : surgeOptional ? (
                    <span className="text-xs text-sas-muted">Optional</span>
                  ) : (
                    <>
                      <AlertCircle className="h-3 w-3 text-yellow-500" />
                      <span className="text-xs text-yellow-500">Not Found</span>
                    </>
                  )}
                </div>
              </div>
              {surgeOptional && !surgeStatus.installed && (
                <div className="text-xs text-sas-muted">Only songs made with Surge XT need it.</div>
              )}
              {surgeStatus.installed && (
                <>
                  {surgeStatus.loadable && surgeStatus.pluginName && (
                    <div className="text-xs text-sas-muted">
                      {surgeStatus.pluginName}
                    </div>
                  )}
                  {!surgeStatus.loadable && (
                    <div className="text-xs text-sas-muted">
                      Installed but not detected by audio engine
                    </div>
                  )}
                </>
              )}
              {!surgeStatus.installed && !surgeStatus.checking && !surgeStatus.installing && (
                <button
                  onClick={() => {
                    if (window.electronAPI && window.electronAPI.surge) {
                      window.electronAPI.surge.install();
                    }
                  }}
                  className="text-xs text-sas-accent hover:text-sas-accent-soft flex items-center gap-1 mt-1"
                >
                  <Download className="h-3 w-3" />
                  Install Surge XT
                </button>
              )}
              {surgeStatus.installing && installProgress && (
                <div className="text-xs text-sas-muted mt-1">
                  {installProgress}
                </div>
              )}
              {surgeStatus.error && (
                <div className="text-xs text-sas-danger mt-1">
                  Error: {surgeStatus.error}
                </div>
              )}
            </div>
            )}

            {/* Presets Status */}
            {!onWeb && (
            <div className="mb-3">
              <div className="flex items-center justify-between mb-1">
                <span className="text-xs font-medium text-sas-muted uppercase tracking-wide">Presets</span>
                <div className="flex items-center space-x-2">
                  {presetsStatus.status === 'checking' ? (
                    <>
                      <Loader2 className="h-3 w-3 animate-spin text-sas-muted" />
                      <span className="text-xs text-sas-muted">Checking...</span>
                    </>
                  ) : presetsStatus.status === 'installed' ? (
                    <>
                      <CheckCircle className="h-3 w-3 text-sas-accent" />
                      <span className="text-xs text-sas-accent">Installed</span>
                    </>
                  ) : presetsStatus.status === 'not_installed' ? (
                    <>
                      <AlertCircle className="h-3 w-3 text-sas-danger" />
                      <span className="text-xs text-sas-danger">Not Installed</span>
                    </>
                  ) : (
                    <>
                      <AlertCircle className="h-3 w-3 text-yellow-500" />
                      <span className="text-xs text-yellow-500">Error</span>
                    </>
                  )}
                </div>
              </div>
              {presetsStatus.status === 'installed' && presetsStatus.version && (
                <div className="text-xs text-sas-muted">
                  Version {presetsStatus.version}
                </div>
              )}
              {presetsStatus.status === 'not_installed' && (
                <div className="text-xs text-sas-muted">
                  Presets not found. Run setup wizard to install.
                </div>
              )}
              {presetsStatus.status === 'error' && presetsStatus.error && (
                <div className="text-xs text-sas-danger">
                  {presetsStatus.error}
                </div>
              )}
            </div>
            )}

            {/* Audio Tool Status */}
            {!onWeb && (
            <div className="mb-3">
              <div className="flex items-center justify-between mb-1">
                <span className="text-xs font-medium text-sas-muted uppercase tracking-wide">Audio Tool</span>
                <div className="flex items-center space-x-2">
                  {audioToolStatus.status === 'checking' ? (
                    <>
                      <Loader2 className="h-3 w-3 animate-spin text-sas-muted" />
                      <span className="text-xs text-sas-muted">Checking...</span>
                    </>
                  ) : audioToolStatus.status === 'installed' ? (
                    <>
                      <CheckCircle className="h-3 w-3 text-sas-accent" />
                      <span className="text-xs text-sas-accent">Ready</span>
                    </>
                  ) : audioToolStatus.status === 'not_installed' ? (
                    <>
                      <AlertCircle className="h-3 w-3 text-sas-danger" />
                      <span className="text-xs text-sas-danger">Not Installed</span>
                    </>
                  ) : (
                    <>
                      <AlertCircle className="h-3 w-3 text-yellow-500" />
                      <span className="text-xs text-yellow-500">Error</span>
                    </>
                  )}
                </div>
              </div>
              {audioToolStatus.status === 'installed' && audioToolStatus.version && (
                <div className="text-xs text-sas-muted">
                  Version {audioToolStatus.version} ({audioToolStatus.architecture})
                </div>
              )}
              {(audioToolStatus.status === 'not_installed' || audioToolStatus.status === 'error') && (
                <>
                  <div className="text-xs text-sas-muted mb-2">
                    {audioToolStatus.status === 'error' && audioToolStatus.error
                      ? audioToolStatus.error
                      : 'Required for audio texture generation.'}
                  </div>
                  <button
                    onClick={async () => {
                      setIsReinstallingAudioTool(true);
                      try {
                        const result = await window.electronAPI.setup.reinstallAudioTool();
                        if (result.success) {
                          console.log('[ConnectionStatus] Audio tool reinstalled successfully');
                          await refreshAudioToolStatus();
                        } else {
                          console.error('[ConnectionStatus] Audio tool reinstall failed:', result.error);
                        }
                      } catch (error) {
                        console.error('[ConnectionStatus] Failed to reinstall audio tool:', error);
                      } finally {
                        setIsReinstallingAudioTool(false);
                      }
                    }}
                    disabled={isReinstallingAudioTool}
                    className="text-xs px-3 py-1.5 bg-sas-surface hover:bg-sas-surface-hover text-sas-text border border-sas-border rounded-md flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {isReinstallingAudioTool ? (
                      <><Loader2 className="h-3 w-3 animate-spin" />Installing...</>
                    ) : (
                      <><Download className="h-3 w-3" />Install Audio Tool</>
                    )}
                  </button>
                </>
              )}
            </div>
            )}

            {/* Audio Engine Status */}
            <div className="mb-3">
              <div className="flex items-center justify-between mb-1">
                <span className="text-xs font-medium text-sas-muted uppercase tracking-wide">Audio Engine</span>
                <div className="flex items-center space-x-2">
                  {audioEngineStatus.status === 'checking' || audioEngineStatus.status === 'starting' ? (
                    <>
                      <Loader2 className="h-3 w-3 animate-spin text-sas-muted" />
                      <span className="text-xs text-sas-muted">
                        {audioEngineStatus.status === 'starting' ? 'Starting...' : 'Checking...'}
                      </span>
                    </>
                  ) : audioEngineStatus.status === 'running' ? (
                    <>
                      <CheckCircle className="h-3 w-3 text-sas-accent" />
                      <span className="text-xs text-sas-accent">Running</span>
                    </>
                  ) : audioEngineStatus.status === 'stopped' ? (
                    <>
                      <AlertCircle className="h-3 w-3 text-sas-danger" />
                      <span className="text-xs text-sas-danger">Stopped</span>
                    </>
                  ) : (
                    <>
                      <AlertCircle className="h-3 w-3 text-yellow-500" />
                      <span className="text-xs text-yellow-500">Error</span>
                    </>
                  )}
                </div>
              </div>
              {audioEngineStatus.status === 'running' && (
                <>
                  {audioEngineStatus.port && (
                    <div className="text-xs text-sas-muted">
                      Port {audioEngineStatus.port}
                      {audioEngineStatus.pid && <span className="ml-2">PID {audioEngineStatus.pid}</span>}
                    </div>
                  )}
                  {audioEngineStatus.graphReady === true && (
                    <div className="flex items-center space-x-1 mt-1">
                      <CheckCircle className="h-3 w-3 text-sas-accent" />
                      <span className="text-xs text-sas-accent">Audio graph ready</span>
                    </div>
                  )}
                </>
              )}
              {(audioEngineStatus.status === 'stopped' || audioEngineStatus.status === 'error') && (
                <>
                  <div className="text-xs text-sas-muted mb-2">
                    {plainError(audioEngineStatus.error, 'The audio engine is not running. Nothing can be played without it.')}
                  </div>
                  <button
                    onClick={async () => {
                      setIsRestartingAudioEngine(true);
                      try {
                        // Use restart when in error state (kills hung process first)
                        // Use start when stopped (no process to kill)
                        const isError = audioEngineStatus.status === 'error';
                        const result = isError
                          ? await window.electronAPI.setup.restartAudioEngine()
                          : await window.electronAPI.setup.startAudioEngine();
                        if (result.status === 'running') {
                          await refreshAudioEngineStatus();
                        } else {
                          console.error('[ConnectionStatus] Audio engine start/restart failed:', result.error);
                        }
                      } catch (error) {
                        console.error('[ConnectionStatus] Failed to start/restart audio engine:', error);
                      } finally {
                        setIsRestartingAudioEngine(false);
                      }
                    }}
                    disabled={isRestartingAudioEngine}
                    className="text-xs px-3 py-1.5 bg-sas-surface hover:bg-sas-surface-hover text-sas-text border border-sas-border rounded-md flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {isRestartingAudioEngine ? (
                      <><Loader2 className="h-3 w-3 animate-spin" />{audioEngineStatus.status === 'error' ? 'Restarting...' : 'Starting...'}</>
                    ) : audioEngineStatus.status === 'error' ? (
                      <><RefreshCw className="h-3 w-3" />Restart Audio Engine</>
                    ) : (
                      <><Play className="h-3 w-3" />Start Audio Engine</>
                    )}
                  </button>
                </>
              )}
            </div>

            {/* DeclarAgent Status */}
            {!onWeb && (
            <div className="mb-3">
              <div className="flex items-center justify-between mb-1">
                <span className="text-xs font-medium text-sas-muted uppercase tracking-wide flex items-center gap-1">
                  AI Agent Bridge
                  {onOpenAgentWorkflows && (
                    <button
                      onClick={(e: React.MouseEvent) => {
                        e.stopPropagation();
                        onOpenAgentWorkflows();
                      }}
                      className="text-sas-muted hover:text-sas-accent transition-colors"
                      aria-label="Open AI Agent Workflows settings"
                      title="Open AI Agent Workflows settings"
                    >
                      <Info className="h-3 w-3" />
                    </button>
                  )}
                </span>
                <div className="flex items-center space-x-2">
                  {/* Native MCP server runs in-process; available when the app
                      is running and has the port. (DeclarAgent retired in
                      Commit D.) */}
                  {toolPort.notice ? (
                    <>
                      <AlertCircle className="h-3 w-3 text-yellow-400" />
                      <span className="text-xs text-yellow-400">Port taken</span>
                    </>
                  ) : (
                    <>
                      <CheckCircle className="h-3 w-3 text-sas-accent" />
                      <span className="text-xs text-sas-accent">Available</span>
                    </>
                  )}
                </div>
              </div>
              <ToolPortNotice notice={toolPort.notice} />
              <div className="text-xs text-sas-muted">
                SSE on port {toolPort.port} · Connect a coding agent (Claude Code, Cursor, etc.) to use agent workflows.
              </div>
              {true && (
                <>
                  <button
                    onClick={() => setShowAgentInstructions(!showAgentInstructions)}
                    className="inline-flex items-center gap-1 text-xs text-sas-accent hover:text-sas-accent-soft mt-1"
                  >
                    <ChevronRight className={`h-3 w-3 transition-transform ${showAgentInstructions ? 'rotate-90' : ''}`} />
                    How to connect an agent
                  </button>
                  {showAgentInstructions && (
                    <div className="mt-2 space-y-2">
                      <div className="p-2 bg-sas-bg border border-sas-border rounded-sm">
                        <p className="text-xs font-medium text-sas-text mb-1.5">Claude Code</p>
                        <p className="text-xs text-sas-muted mb-1">Run this in your terminal (not inside Claude Code):</p>
                        <div className="relative">
                          <div className="text-xs font-mono text-sas-text bg-black/30 p-2 rounded-sm pr-8">
                            claude mcp add signals-and-sorcery -t sse -- http://localhost:{toolPort.port}/sse
                          </div>
                          <button
                            onClick={() => {
                              navigator.clipboard.writeText(
                                `claude mcp add signals-and-sorcery -t sse -- http://localhost:${toolPort.port}/sse`
                              );
                              setCopiedPrompt(true);
                              setTimeout(() => setCopiedPrompt(false), 2000);
                            }}
                            className="absolute top-1.5 right-1.5 p-1 text-sas-muted hover:text-sas-text rounded"
                            aria-label="Copy command"
                            title="Copy command"
                          >
                            {copiedPrompt ? <Check className="h-3 w-3 text-sas-accent" /> : <Copy className="h-3 w-3" />}
                          </button>
                        </div>
                        <p className="text-xs text-sas-muted mt-1">Then start a new Claude Code session.</p>
                      </div>
                      <div className="p-2 bg-sas-bg border border-sas-border rounded-sm">
                        <p className="text-xs font-medium text-sas-text mb-1.5">Other MCP-compatible agents</p>
                        <p className="text-xs text-sas-muted mb-1">Add this SSE endpoint to your agent{"'"}s MCP server configuration:</p>
                        <div className="text-xs font-mono text-sas-text bg-black/30 p-2 rounded-sm">
                          http://localhost:{toolPort.port}/sse
                        </div>
                        <p className="text-xs text-sas-muted mt-1">A discovery file is also written to <span className="font-mono">{window.electronAPI?.setup?.mcpDiscoveryFileHint ?? '~/.signals-and-sorcery/mcp.json'}</span> if your agent supports auto-discovery.</p>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
            )}

            {/* Sample Library Status: a browser tab cannot download the factory packs, so there it speaks only of packs it has */}
            {(!onWeb || sampleLibraryStatus.status === 'installed') && (
            <div className="mb-3">
              <div className="flex items-center justify-between mb-1">
                <span className="text-xs font-medium text-sas-muted uppercase tracking-wide">Sample Library</span>
                <div className="flex items-center space-x-2">
                  {sampleLibraryStatus.status === 'checking' ? (
                    <>
                      <Loader2 className="h-3 w-3 animate-spin text-sas-muted" />
                      <span className="text-xs text-sas-muted">Checking...</span>
                    </>
                  ) : sampleLibraryStatus.status === 'installed' ? (
                    <>
                      <CheckCircle className="h-3 w-3 text-sas-accent" />
                      <span className="text-xs text-sas-accent">Installed</span>
                    </>
                  ) : sampleLibraryStatus.status === 'not_installed' ? (
                    <>
                      <AlertCircle className="h-3 w-3 text-yellow-500" />
                      <span className="text-xs text-yellow-500">Not Installed</span>
                    </>
                  ) : sampleLibraryStatus.status === 'needs_reinstall' ? (
                    <>
                      <AlertCircle className="h-3 w-3 text-yellow-500" />
                      <span className="text-xs text-yellow-500">Needs Reinstall</span>
                    </>
                  ) : (
                    <>
                      <AlertCircle className="h-3 w-3 text-yellow-500" />
                      <span className="text-xs text-yellow-500">Error</span>
                    </>
                  )}
                </div>
              </div>
              {sampleLibraryStatus.status === 'installed' && (
                <div className="text-xs text-sas-muted">
                  {sampleLibraryStatus.sampleCount != null
                    ? `${sampleLibraryStatus.sampleCount} factory samples available`
                    : 'Factory samples available'}
                </div>
              )}
              {sampleLibraryStatus.status === 'not_installed' && (
                <div className="mt-1">
                  <div className="text-xs text-sas-muted mb-2">
                    Download the factory sample library to use samples.
                  </div>
                  <DownloadSampleLibraryButton onDownloadComplete={refreshSampleLibraryStatus} showErrorInline />
                </div>
              )}
              {sampleLibraryStatus.status === 'needs_reinstall' && (
                <div className="mt-1">
                  <div className="text-xs text-yellow-500 mb-2">
                    Sample library needs to be re-installed.
                  </div>
                  <DownloadSampleLibraryButton onDownloadComplete={refreshSampleLibraryStatus} showErrorInline />
                </div>
              )}
              {sampleLibraryStatus.status === 'error' && sampleLibraryStatus.error && (
                <div className="text-xs text-sas-danger">
                  {sampleLibraryStatus.error}
                </div>
              )}
            </div>
            )}

            {/* Error details - only show if there's an actual connection problem */}
            {status.lastError && !allConnected && (
              <div className="mt-3 pt-3 border-t border-sas-border">
                <p className="text-xs text-sas-danger font-medium mb-1">
                  Last Error ({status.lastError.service.toUpperCase()})
                </p>
                <p className="text-xs text-sas-muted">{status.lastError.message}</p>
                <p className="text-xs text-sas-muted/70 mt-1">
                  {new Date(status.lastError.timestamp).toLocaleTimeString()}
                </p>
              </div>
            )}

          </div>
        </div>
      )}
    </div>
  );
};

export default ConnectionStatus;