import React, { createContext, useContext, useState, useEffect, useMemo, useCallback, useRef, ReactNode } from 'react';
import { sameEngineStatusFields, useEngineStatusRecheck } from './engine-status-recheck';
import { BUILT_IN_SYNTH_LIBRARY } from '../../shared/constants/built-in-synth';
import { SAMPLE_PACK_ID } from '../../shared/constants/sample-pack';
import { useTransitionRenderState } from '../hooks/useTransitionRenderState';
import { usePresetsStatus, PresetsStatus } from './presets-status';
import { systemsNotReady, type ReadinessInput, type SystemsNotReady } from './system-readiness';

/**
 * Grace window AFTER a transition render finishes during which we
 * continue to suspend status polling. The engine can take 1-3 seconds
 * to recover post-render (plugin state settlement, file-handle close,
 * The legacy engine cleanup); a poll that lands in that window would fail a
 * live ping and flip the composite "All Systems Connected" indicator
 * to red despite the engine being healthy.
 *
 * Must match `POST_RENDER_GRACE_MS` in
 * `src/main/services/audio-engine-manager.ts` — they're two layers of
 * the same defence.
 */
const POST_RENDER_POLL_GRACE_MS = 5000;

interface ConnectionStatusData {
  // MCP status removed - it's an internal child process that auto-starts with the app
  // Users cannot take action on MCP failures, so no need to show in UI
  bridge: 'connected' | 'connecting' | 'disconnected' | 'error';
  broker?: {
    running: boolean;
    assistants: number;
    plugins: number;
    paired: number;
    external?: boolean;
  };
  lastError?: {
    service: 'bridge' | 'broker';
    message: string;
    timestamp: number;
  };
}

interface SurgeStatusInfo {
  installed: boolean;
  loadable: boolean;
  pluginName?: string;
  installations?: Array<{
    path: string;
    type: string;
    directory: string;
  }>;
  checking: boolean;
  installing: boolean;
  error?: string;
}

interface AudioToolStatus {
  status: 'checking' | 'installed' | 'not_installed' | 'error';
  version?: string | null;
  path?: string | null;
  architecture?: string | null;
  error?: string;
}

interface AudioEngineStatus {
  status: 'checking' | 'running' | 'stopped' | 'error' | 'starting';
  pid?: number;
  port?: number;
  version?: string;
  error?: string;
  graphReady?: boolean;
}

interface SampleLibraryStatus {
  status: 'checking' | 'installed' | 'not_installed' | 'needs_reinstall' | 'error';
  sampleCount?: number;
  error?: string;
}

interface ConnectionContextType {
  connectionStatus: ConnectionStatusData;
  surgeStatus: SurgeStatusInfo;
  apiKeyStatus: 'valid' | 'invalid' | 'checking' | 'unchecked';
  presetsStatus: PresetsStatus;
  audioToolStatus: AudioToolStatus;
  audioEngineStatus: AudioEngineStatus;
  sampleLibraryStatus: SampleLibraryStatus;
  refreshAudioToolStatus: () => Promise<void>;
  refreshAudioEngineStatus: () => Promise<AudioEngineStatus | null>;
  refreshSampleLibraryStatus: () => Promise<void>;
  isAllSystemsConnected: boolean;
  /** Why not, in words, when `isAllSystemsConnected` is false. */
  notReady: SystemsNotReady | null;
  /** What the rule reads, so an action can ask for its own needs (`notReadyFor`, `degradedFor`). */
  readiness: ReadinessInput;
  installProgress: string;
  triggerConnectionFlash: () => void;
  flashTrigger: number;
}

const ConnectionContext = createContext<ConnectionContextType | undefined>(undefined);

export function useConnection(): ConnectionContextType {
  const context = useContext(ConnectionContext);
  if (!context) {
    throw new Error('useConnection must be used within a ConnectionProvider');
  }
  return context;
}

interface ConnectionProviderProps {
  children: ReactNode;
}

/** S-222: a window focus re-checks Surge XT at most this often. */
export const SURGE_FOCUS_RECHECK_MS = 2 * 60 * 1000;

/** S-222: a focus listener that asks for Surge XT's status at most every `minMs` (the first ask is the mount's own). */
export function surgeFocusRecheck(ask: () => void, minMs: number = SURGE_FOCUS_RECHECK_MS, now: () => number = Date.now): () => void {
  let last = now();
  return (): void => {
    if (now() - last < minMs) return;
    last = now();
    ask();
  };
}

export const ConnectionProvider: React.FC<ConnectionProviderProps> = ({ children }) => {
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatusData>({
    bridge: 'disconnected'
  });

  const [surgeStatus, setSurgeStatus] = useState<SurgeStatusInfo>({
    installed: false,
    loadable: false,
    checking: true,
    installing: false
  });

  const [apiKeyStatus, setApiKeyStatus] = useState<'valid' | 'invalid' | 'checking' | 'unchecked'>('unchecked');
  // S-702: read on mount and again when main reports the startup preset install finished
  const presetsStatus = usePresetsStatus();
  const [audioToolStatus, setAudioToolStatus] = useState<AudioToolStatus>({ status: 'checking' });
  const [audioEngineStatus, setAudioEngineStatus] = useState<AudioEngineStatus>({ status: 'checking' });
  const [sampleLibraryStatus, setSampleLibraryStatus] = useState<SampleLibraryStatus>({ status: 'checking' });
  const [flashTrigger, setFlashTrigger] = useState<number>(0);

  const [installProgress, setInstallProgress] = useState<string>('');

  // Suspend status polling while a transition render is in progress (and
  // for a brief grace window after it completes). Without this, the
  // 30s engine poll / 10s audio-tool poll / 30s Surge poll can land
  // during or immediately after a CPU-bound render, fail to get a
  // response, and flip the composite "All Systems Connected" indicator
  // to red despite the engine being healthy.
  //
  // We use a ref (not state) so the setInterval callbacks below read the
  // current value without re-creating their intervals on every change.
  const { isRendering } = useTransitionRenderState();
  const shouldSuspendPollingRef = useRef(false);
  useEffect(() => {
    if (isRendering) {
      shouldSuspendPollingRef.current = true;
      return;
    }
    // Render just finished — keep suspending for the grace window, then
    // resume. If another render starts mid-grace, the effect re-runs
    // with isRendering=true and the flag stays true.
    shouldSuspendPollingRef.current = true;
    const timer = setTimeout(() => {
      shouldSuspendPollingRef.current = false;
    }, POST_RENDER_POLL_GRACE_MS);
    return () => clearTimeout(timer);
  }, [isRendering]);

  useEffect(() => {
    // Get initial status
    window.electronAPI.connection.status()
      .then((initialStatus) => {
        console.log('[ConnectionProvider] Initial status:', initialStatus);
        setConnectionStatus(initialStatus);
      })
      .catch(console.error);

    // Listen for updates
    const handleStatusChange = (status: ConnectionStatusData) => {
      setConnectionStatus(status);
    };

    const handleError = (error: any) => {
      setConnectionStatus(prev => ({ ...prev, lastError: error }));
    };

    // Set up connection listeners
    const cleanupStatusChange = window.electronAPI.connection.onStatusChange(handleStatusChange);
    const cleanupError = window.electronAPI.connection.onError(handleError);

    // Subscribe to engine events for real-time state updates
    // This replaces high-frequency polling with push-based updates
    const engineCleanups: (() => void)[] = [];

    if (window.electronAPI?.engine) {
      // Transport state changes (play/stop/BPM)
      engineCleanups.push(
        window.electronAPI.engine.onTransportStateChanged((data) => {
          console.log('[ConnectionProvider] Transport state changed:', data);
          // Transport state is managed by DeckContext, just log here
        })
      );

      // Track state changes (mute/solo/volume/pan)
      engineCleanups.push(
        window.electronAPI.engine.onTrackStateChanged((data) => {
          console.log('[ConnectionProvider] Track state changed:', data);
          // Track state is managed by LoopWorkstation, just log here
        })
      );

      // Deck state changes
      engineCleanups.push(
        window.electronAPI.engine.onDeckStateChanged((data) => {
          console.log('[ConnectionProvider] Deck state changed:', data);
          // Deck state is managed by DeckContext
        })
      );

      // Project loaded
      engineCleanups.push(
        window.electronAPI.engine.onProjectLoaded((data) => {
          console.log('[ConnectionProvider] Project loaded:', data);
          // Refresh connection status when project loads
          window.electronAPI.connection.status()
            .then(setConnectionStatus)
            .catch(console.error);
        })
      );

      // Graph ready (audio engine prepared for instant playback)
      engineCleanups.push(
        window.electronAPI.engine.onGraphReady((data) => {
          console.log('[ConnectionProvider] Graph ready:', data.graphReady);
          setAudioEngineStatus(prev => ({ ...prev, graphReady: data.graphReady }));
        })
      );

      console.log('[ConnectionProvider] Engine event listeners registered');
    }

    // Reduced polling interval (30s) - now just a health check fallback
    // Engine events handle real-time state updates
    const statusInterval = setInterval(() => {
      // Suspend all status polls during a transition render (and for a
      // brief grace window after). See `shouldSuspendPollingRef` above.
      if (shouldSuspendPollingRef.current) return;

      // Refresh connection status (health check)
      window.electronAPI.connection.status()
        .then((newStatus) => {
          console.log('[ConnectionProvider] Health check status:', newStatus);
          setConnectionStatus(newStatus);
        })
        .catch(error => {
          console.error('Failed to refresh connection status:', error);
        });

    }, 30000); // Check every 30 seconds (reduced from 5s - events handle real-time)

    // S-222 (D-094): Surge XT's install state only moves on an install / uninstall — the in-app ones
    // report themselves; a manual one happens outside the app, so look again when the window comes
    // back into focus (at most every 2 minutes), not every 30 s.
    const onFocusSurge = surgeFocusRecheck((): void => window.electronAPI?.surge?.checkStatus());
    window.addEventListener('focus', onFocusSurge);

    // Surge XT status handling
    let cleanupSurgeStatus: (() => void) | undefined;
    let cleanupSurgeProgress: (() => void) | undefined;

    if (window.electronAPI && window.electronAPI.surge) {
      cleanupSurgeStatus = window.electronAPI.surge.onStatusUpdate((status: SurgeStatusInfo) => {
        // The main process re-emits this on every engine (re)connect — a
        // near-constant bursty stream, almost always with unchanged values.
        // Bail out when nothing meaningful changed so the context value keeps
        // its identity and we don't re-render the whole workstation tree
        // several times a second on no-op updates.
        setSurgeStatus(prev =>
          prev.installed === status.installed &&
          prev.loadable === status.loadable &&
          prev.checking === status.checking &&
          prev.installing === status.installing &&
          prev.pluginName === status.pluginName &&
          prev.error === status.error
            ? prev
            : status
        );
      });
      cleanupSurgeProgress = window.electronAPI.surge.onInstallProgress((data: { message: string }) => {
        setInstallProgress(data.message);
      });

      // Request initial status
      window.electronAPI.surge.checkStatus();
    }

    // Cleanup function
    return () => {
      window.removeEventListener('focus', onFocusSurge);
      if (cleanupStatusChange) cleanupStatusChange();
      if (cleanupError) cleanupError();
      if (cleanupSurgeStatus) cleanupSurgeStatus();
      if (cleanupSurgeProgress) cleanupSurgeProgress();
      // Clean up engine event listeners
      engineCleanups.forEach(cleanup => cleanup());
      clearInterval(statusInterval);
    };
  }, []);

  // Track apiKeyStatus in a ref to avoid stale closures and skip no-op updates
  const apiKeyStatusRef = useRef(apiKeyStatus);
  useEffect(() => {
    apiKeyStatusRef.current = apiKeyStatus;
  }, [apiKeyStatus]);

  // Check Clerk authentication status periodically (every 30 seconds) and on mount
  useEffect(() => {
    const checkAuthentication = async (): Promise<void> => {
      // Only show 'checking' on the very first check (unchecked → checking)
      // Subsequent polls skip the intermediate state to avoid re-render cascades
      if (apiKeyStatusRef.current === 'unchecked') {
        setApiKeyStatus('checking');
      }

      try {
        // Check if user has a valid, non-expired Clerk token
        const result = await window.electronAPI.auth.hasToken();
        const wasAuthenticated = apiKeyStatusRef.current === 'valid';
        let isNowAuthenticated = result.success && result.hasToken;

        // Also verify the token hasn't expired (JWT exp claim)
        if (isNowAuthenticated) {
          const expiryResult = await window.electronAPI.auth.isTokenExpired();
          if (expiryResult.expired) {
            console.warn('[ConnectionProvider] Token exists but has expired');
            isNowAuthenticated = false;
          }
        }

        const newStatus = isNowAuthenticated ? 'valid' : 'invalid';

        // Only update state if the value actually changed — skip no-op updates
        if (newStatus !== apiKeyStatusRef.current) {
          setApiKeyStatus(newStatus);
        }

        // Trigger flash if authentication was lost
        if (wasAuthenticated && !isNowAuthenticated) {
          console.warn('[ConnectionProvider] Authentication lost - triggering flash');
          setFlashTrigger(prev => prev + 1);
        }
      } catch (error) {
        console.error('[ConnectionProvider] Failed to check authentication:', error);
        if (apiKeyStatusRef.current !== 'invalid') {
          setApiKeyStatus('invalid');
        }
      }
    };

    // Check immediately on mount
    checkAuthentication();

    // Then check every 30 seconds (more frequent than API key validation since auth can expire)
    const interval = setInterval(checkAuthentication, 30 * 1000);

    return () => clearInterval(interval);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Check audio tool installation status
  // Wrapped in useCallback to expose as a refresh function
  const refreshAudioToolStatus = useCallback(async () => {
    try {
      setAudioToolStatus({ status: 'checking' });
      const result = await window.electronAPI.setup.checkAudioTool();

      if (result.installed) {
        setAudioToolStatus({
          status: 'installed',
          version: result.version,
          path: result.path,
          architecture: result.architecture
        });
      } else {
        setAudioToolStatus({
          status: 'not_installed',
          error: result.error
        });
      }
    } catch (error) {
      console.error('Failed to check audio tool installation:', error);
      setAudioToolStatus({
        status: 'error',
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }, []);

  // Track audio tool status in a ref to avoid effect re-runs
  const audioToolStatusRef = useRef(audioToolStatus.status);
  useEffect(() => {
    audioToolStatusRef.current = audioToolStatus.status;
  }, [audioToolStatus.status]);

  // Check audio tool status on mount and periodically until installed
  useEffect(() => {
    // Check on mount
    refreshAudioToolStatus();

    // Then check every 10 seconds until installed (the same interval as the engine connectivity check)
    const interval = setInterval(() => {
      // Suspend during transition renders + grace window.
      if (shouldSuspendPollingRef.current) return;
      // Only keep checking if not yet installed (use ref to get current value)
      if (audioToolStatusRef.current !== 'installed') {
        refreshAudioToolStatus();
      }
    }, 10 * 1000);

    return () => clearInterval(interval);
  }, [refreshAudioToolStatus]);

  // Audio Engine status check and auto-start
  const refreshAudioEngineStatus = useCallback(async () => {
    try {
      const result = await window.electronAPI.setup.checkAudioEngine();
      const next: AudioEngineStatus = {
        status: result.status,
        pid: result.pid,
        port: result.port,
        version: result.version,
        error: result.error
      };
      // S-663 NIT 2: a read that changes no field keeps the previous object (no re-render of every consumer).
      setAudioEngineStatus(prev => (sameEngineStatusFields(prev, next) ? prev : next));
      return result;
    } catch (error) {
      console.error('Failed to check audio engine status:', error);
      setAudioEngineStatus({
        status: 'error',
        error: error instanceof Error ? error.message : String(error)
      });
      return null;
    }
  }, []);

  // Track audio engine status in a ref to avoid effect re-runs
  const audioEngineStatusRef = useRef(audioEngineStatus.status);
  useEffect(() => {
    audioEngineStatusRef.current = audioEngineStatus.status;
  }, [audioEngineStatus.status]);

  // Auto-start audio engine on mount, then check periodically
  useEffect(() => {
    const initAudioEngine = async () => {
      // First check if already running
      const status = await refreshAudioEngineStatus();

      // If not running and not starting, auto-start it
      if (status && status.status !== 'running' && status.status !== 'starting') {
        console.log('[ConnectionProvider] Audio engine not running, starting...');
        try {
          const startResult = await window.electronAPI.setup.startAudioEngine();
          setAudioEngineStatus({
            status: startResult.status,
            pid: startResult.pid,
            port: startResult.port,
            error: startResult.error
          });
        } catch (error) {
          console.error('[ConnectionProvider] Failed to start audio engine:', error);
          setAudioEngineStatus({
            status: 'error',
            error: error instanceof Error ? error.message : String(error)
          });
        }
      }
    };

    initAudioEngine();

    // Then check every 30 seconds (health check fallback - events handle real-time)
    const interval = setInterval(() => {
      // Suspend during transition renders + grace window.
      if (shouldSuspendPollingRef.current) return;
      refreshAudioEngineStatus();
    }, 30 * 1000);

    return () => clearInterval(interval);
  }, [refreshAudioEngineStatus]);

  // S-663: a status that is not settled ('starting': an engine start or swap in flight; 'error': possibly a transient
  // miss) is read again within seconds rather than at the next 30 s poll, so a start that has finished shows as
  // running at once. A real failure keeps answering 'error' and keeps showing. The chain re-arms on its own counter
  // (red team NITs 1-2: through a suspended tick, and when a read changes nothing).
  useEngineStatusRecheck(audioEngineStatus.status, refreshAudioEngineStatus, shouldSuspendPollingRef);

  // A project that was just loaded came from an engine that runs: Play must not wait for the next read to be allowed.
  useEffect(() => window.electronAPI?.engine?.onProjectLoaded(() => { void refreshAudioEngineStatus(); }), [refreshAudioEngineStatus]);

  // Check sample library installation status (deep check: flag + DB)
  const refreshSampleLibraryStatus = useCallback(async () => {
    try {
      setSampleLibraryStatus({ status: 'checking' });
      const result = await window.electronAPI.samplePack.checkInstallation(SAMPLE_PACK_ID);

      if (result.installed) {
        setSampleLibraryStatus({ status: 'installed', sampleCount: result.dbSampleCount });
      } else if (result.flagInstalled && result.dbSampleCount === 0) {
        setSampleLibraryStatus({ status: 'needs_reinstall' });
      } else {
        setSampleLibraryStatus({ status: 'not_installed' });
      }
    } catch (error) {
      console.error('Failed to check sample library installation:', error);
      setSampleLibraryStatus({
        status: 'error',
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }, []);

  // Check sample library on mount
  useEffect(() => {
    refreshSampleLibraryStatus();
  }, [refreshSampleLibraryStatus]);

  // Function to trigger connection flash animation
  // Memoized to prevent triggering re-renders in consuming components
  const triggerConnectionFlash = useCallback(() => {
    setFlashTrigger(prev => prev + 1);
  }, []);

  // Calculate if all LOCAL systems are connected
  // Auth is intentionally excluded — it's only needed for API calls (LLM generation),
  // not local system readiness (playback, scene switching, track management).
  // When auth expires, API calls fail at the call site with proper error toasts.
  // One rule, shared with the status pill and every guarded action (system-readiness.ts).
  const readiness = useMemo((): ReadinessInput => ({
    // The built-in synth needs no plug-in; a saved song's Surge XT tracks do (surgeLoadable).
    synthLoadable: surgeStatus.loadable || presetsStatus.version === BUILT_IN_SYNTH_LIBRARY,
    surgeLoadable: surgeStatus.loadable,
    synthPending: surgeStatus.checking || surgeStatus.installing || presetsStatus.status === 'checking',
    presets: presetsStatus,
    audioTool: audioToolStatus,
    engine: audioEngineStatus,
  }), [surgeStatus, presetsStatus, audioToolStatus, audioEngineStatus]);
  const notReady = useMemo(() => systemsNotReady(readiness), [readiness]);
  const isAllSystemsConnected = notReady === null;

  // Memoize context value to prevent unnecessary re-renders
  const value = useMemo(() => ({
    connectionStatus,
    surgeStatus,
    apiKeyStatus,
    presetsStatus,
    audioToolStatus,
    audioEngineStatus,
    sampleLibraryStatus,
    refreshAudioToolStatus,
    refreshAudioEngineStatus,
    refreshSampleLibraryStatus,
    isAllSystemsConnected,
    notReady,
    readiness,
    installProgress,
    triggerConnectionFlash,
    flashTrigger
  }), [
    connectionStatus,
    surgeStatus,
    apiKeyStatus,
    presetsStatus,
    audioToolStatus,
    audioEngineStatus,
    sampleLibraryStatus,
    refreshAudioToolStatus,
    refreshAudioEngineStatus,
    refreshSampleLibraryStatus,
    isAllSystemsConnected,
    notReady,
    readiness,
    installProgress,
    flashTrigger
  ]);

  return (
    <ConnectionContext.Provider value={value}>
      {children}
    </ConnectionContext.Provider>
  );
};