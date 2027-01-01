/**
 * Binding Context
 *
 * React context for the open project's binding state (binding:getState): a new-engine project, or none.
 * S-591C removed the legacy strict-binding actions (bind / unbind) and the old-DAW-shaped fields: they could only
 * reach the retired music database (D-672).
 */

import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, ReactNode } from 'react';
import { useConnection } from './ConnectionContext';
import { plainError } from '../../shared/plain-error';

/** Binding states: no project open, or an open project with the engine up or down. */
export type BindingState =
  | 'UNBOUND'
  | 'BOUND_CONNECTED'
  | 'BOUND_DISCONNECTED';

/**
 * Information about the bound project
 */
export interface BoundProjectInfo {
  playbackOwner?: number;
  bindingRevision?: string;
  projectId: string;
  projectName: string;
  /** The open `.sasproject` package ('' when unknown). */
  path: string;
  /** Desktop→cloud join key for the arranger: document_id || project id. */
  documentId?: string;
  /** S-483 (doc 12 §2.2): set for a core (.sasproject) project only. */
  kind?: 'core';
  /** Storage origin badge: 'cloud' (SAS SaaS) or 'local' (device/browser). */
  origin?: 'cloud' | 'local';
  /** Project document format version (e.g. 1). */
  formatVersion?: number;
  /** S-483: the core project opened read-only; every write refuses. */
  readOnly?: boolean;
  /** S-483: the sticky banner for a core project (read-only, edits only in memory). */
  banner?: { severity: 'error' | 'warning' | 'info'; title: string; message: string } | null;
  /** S-533: a core project's line for what plays differently from the document (a plugin bypassed, samples silent). */
  playback?: { severity: 'error' | 'warning' | 'info'; title: string; message: string } | null;
  /** S-533: the engine core's plugin host when it is down or restarting (`restartHelps`: offer Restart). */
  pluginHost?: { severity: 'error' | 'warning' | 'info'; title: string; message: string; restartHelps: boolean } | null;
  /** S-527: the project menu's "Empty set-aside edits…" for a core project (null/absent: not offered). */
  emptyTrash?: { available: boolean; text: string } | null;
  /** Edits an open set aside are in the project's trash: the project menu offers to bring them back. */
  setAside?: boolean;
}

/**
 * Required action from user
 */
export type RequiredAction =
  | 'none'
  | 'connect-engine';

/**
 * Context value
 */
export interface BindingContextValue {
  /** Current binding state */
  state: BindingState;

  /** The open project (if any) */
  boundProject: BoundProjectInfo | null;

  /** Whether the engine process runs */
  engineConnected: boolean;

  /** Whether we can proceed with normal operations */
  canOperate: boolean;

  /** Action required from user */
  requiredAction: RequiredAction;

  /** Loading state */
  isLoading: boolean;

  /** Error message if any */
  error: string | null;

  /** Launch the open project (a new-engine project is already open in the core: nothing to do) */
  launchBoundProject: () => Promise<boolean>;

  /** Refresh binding state */
  /** `quiet`: a background health refresh — no loading flicker, no re-render when nothing changed (S-222). */
  refreshState: (opts?: { quiet?: boolean }) => Promise<void>;
}

const BindingContext = createContext<BindingContextValue | null>(null);

/**
 * Hook to use binding context
 */
export function useBinding(): BindingContextValue {
  const context = useContext(BindingContext);
  if (!context) {
    throw new Error('useBinding must be used within a BindingProvider');
  }
  return context;
}

/**
 * Props for BindingProvider
 */
interface BindingProviderProps {
  children: ReactNode;
}

/**
 * Binding Provider Component
 *
 * Manages binding state and provides it to all child components.
 */
/** S-222: the same bound project, field by field. */
export function sameBoundProject(a: BoundProjectInfo | null, b: BoundProjectInfo | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.projectId === b.projectId &&
    a.projectName === b.projectName &&
    a.path === b.path &&
    a.documentId === b.documentId &&
    a.playbackOwner === b.playbackOwner &&
    a.bindingRevision === b.bindingRevision &&
    a.kind === b.kind &&
    a.origin === b.origin &&
    a.formatVersion === b.formatVersion &&
    a.readOnly === b.readOnly &&
    (a.banner?.title ?? null) === (b.banner?.title ?? null) &&
    (a.banner?.message ?? null) === (b.banner?.message ?? null) &&
    (a.playback?.title ?? null) === (b.playback?.title ?? null) &&
    (a.playback?.message ?? null) === (b.playback?.message ?? null) &&
    (a.pluginHost?.message ?? null) === (b.pluginHost?.message ?? null) &&
    (a.pluginHost?.restartHelps ?? null) === (b.pluginHost?.restartHelps ?? null) &&
    (a.setAside ?? false) === (b.setAside ?? false) &&
    (a.emptyTrash?.available ?? null) === (b.emptyTrash?.available ?? null) &&
    (a.emptyTrash?.text ?? null) === (b.emptyTrash?.text ?? null)
  );
}

export function BindingProvider({ children }: BindingProviderProps): React.ReactElement {
  // Get connection status to gate binding checks
  const { isAllSystemsConnected } = useConnection();

  const [state, setState] = useState<BindingState>('UNBOUND');
  const [boundProject, setBoundProject] = useState<BoundProjectInfo | null>(null);
  const [engineConnected, setEngineConnected] = useState(false);
  const [canOperate, setCanOperate] = useState(false);
  const [requiredAction, setRequiredAction] = useState<RequiredAction>('none');
  const [refreshing, setRefreshing] = useState(true);
  const [launching, setLaunching] = useState(false);
  const isLoading = refreshing || launching;
  const latestRefresh = React.useRef(0);
  const foregroundRequest = React.useRef(0);
  const settledRefresh = React.useRef(0);
  const [error, setError] = useState<string | null>(null);

  /**
   * Refresh binding state from main process
   */
  const refreshState = useCallback(async (opts?: { quiet?: boolean }): Promise<void> => {
    const quiet = opts?.quiet === true;
    const request = ++latestRefresh.current;
    try {
      if (!quiet) {
        foregroundRequest.current = request;
        setRefreshing(true);
      }
      setError(null);

      const result = await window.electronAPI.binding.getState();
      if (request !== latestRefresh.current) return;

      if (result.success) {
        setState((result.state as BindingState) || 'UNBOUND');
        const nextBound: BoundProjectInfo | null = result.boundProject ? {
          projectId: result.boundProject.projectId,
          projectName: result.boundProject.projectName,
          path: result.boundProject.path || '',
          documentId: result.boundProject.documentId,
          ...(result.boundProject.origin === 'cloud' || result.boundProject.origin === 'local'
            ? { origin: result.boundProject.origin }
            : {}),
          ...(typeof result.boundProject.formatVersion === 'number'
            ? { formatVersion: result.boundProject.formatVersion }
            : {}),
          // S-483: core-project fields, only when the main process sent them.
          ...(result.boundProject.kind === 'core'
            ? {
                kind: 'core' as const,
                playbackOwner: result.boundProject.playbackOwner,
                ...(typeof result.boundProject.bindingRevision === 'string' ? { bindingRevision: result.boundProject.bindingRevision } : {}),
                readOnly: result.boundProject.readOnly === true,
                banner: result.boundProject.banner ?? null,
                playback: result.boundProject.playback ?? null,
                pluginHost: result.boundProject.pluginHost ?? null,
                emptyTrash: result.boundProject.emptyTrash ?? null,
                setAside: Boolean(result.boundProject.setAside),
              }
            : {}),
        } : null;
        // S-222 (D-094): the 30 s health refresh returns the same project almost always — keep the
        // object (and the context value) when nothing changed, so the workstation doesn't re-render.
        setBoundProject((prev: BoundProjectInfo | null): BoundProjectInfo | null => (sameBoundProject(prev, nextBound) ? prev : nextBound));
        setEngineConnected(result.engineConnected || false);
        setCanOperate(result.canOperate || false);
        setRequiredAction((result.requiredAction as RequiredAction) || 'none');
      } else {
        setError(plainError(result.error, 'The app could not find out which project is open. Open one from the list.'));
      }
    } catch (err) {
      if (request !== latestRefresh.current) return;
      console.error('[BindingContext] Error refreshing state:', err);
      setError(plainError(err));
    } finally {
      // A poll can own the newest data while the foreground request is still pending.
      if (request === foregroundRequest.current) foregroundRequest.current = 0;
      if (request === latestRefresh.current) settledRefresh.current = request;
      if (!foregroundRequest.current && settledRefresh.current === latestRefresh.current) setRefreshing(false);
    }
  }, []);

  /**
   * Launch the open project
   */
  const launchBoundProject = useCallback(async (): Promise<boolean> => {
    try {
      setLaunching(true);
      setError(null);

      const result = await window.electronAPI.binding.launchProject();

      if (result.success) {
        return true;
      } else {
        setError(plainError(result.error, 'The project did not open. Try again.'));
        return false;
      }
    } catch (err) {
      console.error('[BindingContext] Error launching project:', err);
      setError(plainError(err));
      return false;
    } finally {
      setLaunching(false);
    }
  }, []);

  // Initialize on mount
  useEffect(() => {
    refreshState();
    return () => { latestRefresh.current += 1; };
  }, [refreshState]);

  // Subscribe to engine project loaded events for automatic refresh
  // This replaces high-frequency polling with push-based updates
  useEffect(() => {
    // Subscribe to project loaded events from engine using new engine API
    const unsubscribe = window.electronAPI.engine?.onProjectLoaded?.(() => {
      console.log('[BindingContext] Engine project loaded event received, refreshing binding state');
      refreshState();
    });

    // S-533: the engine core's plugin host line (down, restarting, back up) follows its event at once, quietly.
    const events = (window.electronAPI as unknown as {
      events?: { onDomainEvent?: (type: string, cb: (event: unknown) => void) => () => void };
    }).events;
    const unsubscribeHost = events?.onDomainEvent?.('plugin-host:changed', (): void => {
      void refreshState({ quiet: true });
    });

    // The open project became another one without this window asking: a Save As made by a tool or an API call
    // moves the document to its copy. The header and the project menu follow at once, not at the next health poll.
    const unsubscribeSwitched = events?.onDomainEvent?.('project:switched', (): void => {
      void refreshState({ quiet: true });
    });
    // Nor when it was closed by a command: the page went on showing the closed song until the next health poll, and for
    // good while the setup is not complete, because nothing is polled then.
    const unsubscribeClosed = events?.onDomainEvent?.('project:closed', (): void => {
      void refreshState({ quiet: true });
    });

    // Also subscribe to scene activation events which may affect binding state
    const unsubscribeScene = window.electronAPI.engine?.onSceneActivated?.(() => {
      console.log('[BindingContext] Scene activated event received, refreshing binding state');
      refreshState();
    });

    return () => {
      unsubscribe?.();
      unsubscribeScene?.();
      unsubscribeHost?.();
      unsubscribeSwitched?.();
      unsubscribeClosed?.();
    };
  }, [refreshState]);

  // Minimal polling for binding state (every 30 seconds)
  // Engine events now handle real-time state updates, polling is health check only
  // Only check binding state when all systems are connected
  useEffect(() => {
    const interval = setInterval(() => {
      // Don't poll for binding state until all systems are connected
      if (!isAllSystemsConnected) {
        return;
      }
      void refreshState({ quiet: true });
    }, 30000); // Health check fallback - engine events handle real-time updates

    return () => clearInterval(interval);
  }, [refreshState, isAllSystemsConnected]);

  // S-222 (D-094): a stable value — consumers (the whole workstation) re-render only when a field moves.
  const value: BindingContextValue = useMemo(
    () => ({
      state,
      boundProject,
      engineConnected,
      canOperate,
      requiredAction,
      isLoading,
      error,
      launchBoundProject,
      refreshState
    }),
    [state, boundProject, engineConnected, canOperate, requiredAction, isLoading, error, launchBoundProject, refreshState]
  );

  return (
    <BindingContext.Provider value={value}>
      {children}
    </BindingContext.Provider>
  );
}

