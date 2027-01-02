import React, { useCallback, useEffect, useState, useRef } from 'react';
import { LoopWorkstation } from '../components/LoopWorkstation';
import { ArrangerPanel } from '../components/ArrangerPanel';
import ConnectionStatus from '../components/ConnectionStatus';
import KeyboardShortcuts from '../components/KeyboardShortcuts';
import Settings from '../components/Settings';
import { ProjectBindingModal } from '../components/ProjectBindingModal';
import { DialogPanel } from '../components/DialogPanel';
import { ownsEscape } from '../hooks/useModalEscape';
import { ProjectSelector } from '../components/ProjectSelector';
import { SetAsideModal } from '../components/SetAsideModal';
import { ProjectNameModal } from '../components/ProjectNameModal';
import { AbletonExportProgressBanner } from '../components/AbletonExportProgressBanner';
import { abletonSent } from '../utils/ableton-sent';
import { ProjectSaveProgressModal } from '../components/ProjectSaveProgressModal';
import { UserSampleImportWizard } from '../components/UserSampleImportWizard';
import { useBinding } from '../contexts/BindingContext';
import { useUndoAvailability } from '../hooks/useUndoAvailability';
import { trackFocus } from '../services/track-focus';
import { DeckProvider } from '../contexts/DeckContext';
import { UIOrchestratorProvider } from '../orchestration/UIOrchestrator';
import { useAppSelector, useAppDispatch } from '../store/hooks';
import { keepingWords } from '../components/loop-workstation/contract-draft';
import { loginWithClerk, cancelLogin, shouldShowSignupGate, lateSignInCallback, LOGIN_SUPERSEDED } from '../store/slices/authSlice';
import { useDeckColumnResize } from '../hooks/useDeckColumnResize';
import { DeckRows } from '../components/DeckRows';
import { ArrangementPane } from '../components/arranger/ArrangementPane';
import { composeReveal } from '../services/compose-reveal';
import { useArcaneBackgrounds } from '../hooks/useArcaneBackgrounds';
import { useDocumentDirty } from '../hooks/useDocumentDirty';
import { APP_DISPLAY_NAME } from '../../shared/constants/app-display-name';
import { isBrowserShimActive } from '../services/browserModeAuth';
import { OpensWhat } from '../components/OpensWhat';
import { ArcaneCrest, ArcaneSpinner } from '../components/ArcaneSpinner';
import { isComposingKey } from '../services/edit-command-router';

// Same platform derivation as useKeyboardShortcuts — Windows/Linux users get
// Ctrl-based tooltip hints, not mac glyphs.
const IS_MAC = typeof navigator !== 'undefined' && navigator.platform.toUpperCase().includes('MAC');
const MOD = IS_MAC ? '⌘' : 'Ctrl+';
const SHIFT_MOD = IS_MAC ? '⇧⌘' : 'Ctrl+Shift+';
const MOBILE_VIEW_STORAGE_KEY = 'sas-mobile-lab-view';

function isMobileLabViewport(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia('(max-width: 639px)').matches;
  }
  return window.innerWidth < 640;
}

function readInitialMobileTransitions(isBrowserMode: boolean): boolean {
  if (!isBrowserMode || !isMobileLabViewport()) return false;
  try {
    return window.localStorage.getItem(MOBILE_VIEW_STORAGE_KEY) === 'transitions';
  } catch {
    return false;
  }
}

const WorkstationPage: React.FC = () => {
  const isBrowserMode = typeof window !== 'undefined' && isBrowserShimActive(window.electronAPI);
  const [showSettings, setShowSettings] = useState(false);
  const [settingsInitialSection, setSettingsInitialSection] = useState<string | undefined>(undefined);
  const [showProjectMenu, setShowProjectMenu] = useState(false);
  const [showSetAside, setShowSetAside] = useState(false);
  const [showProjectSelector, setShowProjectSelector] = useState(false);
  const [projectSelectorMode, setProjectSelectorMode] = useState<'switch' | 'bind'>('switch');
  const [projectNameModalMode, setProjectNameModalMode] = useState<'create' | 'rename' | null>(null);
  const [projectNameSubmitting, setProjectNameSubmitting] = useState(false);
  const namingRef = useRef(false);
  namingRef.current = projectNameSubmitting;
  const [projectNameError, setProjectNameError] = useState<string | null>(null);
  const projectMenuRef = useRef<HTMLDivElement>(null);
  // Undo/redo nav-button enabled state. Executed in LoopWorkstation; we just
  // reflect availability here and re-query whenever it changes.
  // The nav buttons follow the history whichever door made the edit (#683 row 83).
  const { canUndo, canRedo, olderGone } = useUndoAvailability();
  const { getBackgroundStyle } = useArcaneBackgrounds();
  const { canOperate, state, boundProject, refreshState, isLoading: bindingIsLoading } = useBinding();
  const isDocumentDirty = useDocumentDirty();
  const [initialMobileTransitions] = useState(() => readInitialMobileTransitions(isBrowserMode));
  const rows = useDeckColumnResize(initialMobileTransitions ? { initialCollapsed: 'top' } : {});
  const { applyMode, openRow, collapseRow } = rows;
  const [arrangerTabRequest, setArrangerTabRequest] = useState<{ tab: 'arrangement' | 'transitions'; seq: number } | null>(
    () => (initialMobileTransitions ? { tab: 'transitions', seq: 1 } : null),
  );
  const openMobileTransitions = useCallback((): void => {
    const narrow = isMobileLabViewport();
    if (rows.collapsed === 'top') {
      if (narrow) collapseRow('bottom');
      else openRow('top');
      return;
    }
    void Promise.resolve(window.electronAPI?.deck?.stopAll?.()).then(() => window.electronAPI?.deck?.releaseAudioFocus?.());
    setArrangerTabRequest((prev) => ({ tab: 'transitions', seq: (prev?.seq ?? 0) + 1 }));
    if (narrow) collapseRow('top');
    else openRow('bottom');
  }, [rows.collapsed, collapseRow, openRow]);
  // an arranger track focus waits while Compose is folded away (never unfolding it)
  // and runs when it's shown again.
  const composeFolded = rows.collapsed === 'top';
  useEffect(() => composeReveal().setVisible(!composeFolded), [composeFolded]);
  // Stop Scene playback whenever the user enters Transitions view (compose folded on mobile).
  useEffect(() => {
    if (composeFolded) {
      void Promise.resolve(window.electronAPI?.deck?.stopAll?.()).then(() => window.electronAPI?.deck?.releaseAudioFocus?.());
    }
  }, [composeFolded]);
  // Persist mobile Lab view (Compose vs Transitions) across page refreshes.
  useEffect(() => {
    if (!isBrowserMode || !isMobileLabViewport()) return;
    try {
      if (rows.collapsed === 'top') window.localStorage.setItem(MOBILE_VIEW_STORAGE_KEY, 'transitions');
      else if (rows.collapsed === 'bottom') window.localStorage.setItem(MOBILE_VIEW_STORAGE_KEY, 'compose');
    } catch {
      /* ignore storage refusal */
    }
  }, [isBrowserMode, rows.collapsed]);
  // the track in focus in Compose stays marked — touching another Compose row moves the
  // mark there; another project starts with none.
  useEffect(() => trackFocus().attachInteraction(), []);
  const focusProjectId = boundProject?.projectId ?? null;
  useEffect(() => {
    trackFocus().clear();
  }, [focusProjectId]);
  // compose ⇄ arrange: the rows follow the mode. Arrange reopens a
  // folded arranger; otherwise a fold survives mode switches.
  const onArrangeModeChange = useCallback((arrangeMode: boolean): void => applyMode(arrangeMode), [applyMode]);
  const showComposer = useCallback((): void => {
    if (typeof window !== 'undefined' && window.innerWidth < 640) collapseRow('bottom');
    else openRow('top');
  }, [collapseRow, openRow]);
  const showArranger = useCallback((): void => openRow('bottom'), [openRow]);

  // Auth state for unified login modal
  const dispatch = useAppDispatch();
  const { clerkUser, isAuthenticating, isProfileChecked, profileCheckFailure, needsLoginAttention, loginError } =
    useAppSelector((state) => state.auth);
  const isE2ETestMode = typeof window !== 'undefined' &&
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ((window as any).__E2E_TEST_MODE__ === true || window.__E2E_TEST_MODE__ === true);
  // Gate predicate lives in authSlice (pure, unit-tested). Notably it does
  // NOT gate on 'unreachable' profile failures — an offline launch must not
  // lock a registered user out — and ignores the transient isLoading so
  // window-focus refetches don't unmount/remount the overlay.
  const [signupGateDismissed, setSignupGateDismissed] = useState(false);
  useEffect(() => {
    if (clerkUser) setSignupGateDismissed(false);
  }, [clerkUser]);
  const rawShowSignupGate = shouldShowSignupGate(
    { clerkUser, isProfileChecked, profileCheckFailure, isAuthenticating, loginError },
    isE2ETestMode,
    isBrowserMode
  );
  const showSignupGate = rawShowSignupGate && !(isBrowserMode && signupGateDismissed);
  // Re-auth: this person HAD a session (expired token / auth-expired event).
  // Show "sign back in" copy instead of "create your free account".
  const isReauth = profileCheckFailure === 'auth' || needsLoginAttention;
  const dismissSignupGate = useCallback((): void => {
    setSignupGateDismissed(true);
    dispatch(cancelLogin());
  }, [dispatch]);
  // Shared sign-in entry point. The arranger cover needs its own: when the
  // profile check failed as 'unreachable' the signup gate deliberately stays
  // down, so the cover's button is the only sign-in affordance on screen.
  const startClerkLogin = useCallback(async (): Promise<void> => {
    setSignupGateDismissed(false);
    try {
      await dispatch(loginWithClerk()).unwrap();
    } catch (error) {
      if (error !== LOGIN_SUPERSEDED) {
        console.error('[WorkstationPage] Login failed:', error);
      }
    }
  }, [dispatch]);
  // a browser came back for an expired / replaced / cancelled sign-in. Its page already
  // said so; here the gate shows the notice with "Try again". When the gate is down (signed in, or an
  // offline launch) a signed-out user still gets a toast with the same action.
  const showSignupGateRef = useRef(false);
  showSignupGateRef.current = showSignupGate;
  useEffect(() => {
    const onLate = window.electronAPI?.auth?.onLateCallback;
    if (!onLate) return;
    return onLate(({ reason }: { reason: string }) => {
      dispatch(lateSignInCallback(reason));
      if (!showSignupGateRef.current && !clerkUser) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const showToast = (window as any).showToast as ((opts: unknown) => void) | undefined;
        showToast?.({
          type: 'warning',
          title: 'Sign-in link expired or replaced',
          message: 'That browser sign-in no longer counts.',
          duration: 0,
          action: { label: 'Try again', onClick: () => void startClerkLogin() },
        });
      }
    });
  }, [dispatch, clerkUser, startClerkLogin]);
  // Listen for settings event. Callers can pass `{ detail: { section } }`
  // on a CustomEvent to deep-link into a specific Settings subsection
  const handleCloseSettings = useCallback((): void => {
    setShowSettings(false);
    setSettingsInitialSection(undefined);
  }, []);

  // (e.g. the recorder panel opens "Audio In / Out" when no input is set).
  useEffect(() => {
    const handleOpenSettings = (event: Event): void => {
      const detail = (event as CustomEvent<{ section?: string }>).detail;
      setSettingsInitialSection(detail?.section);
      setShowSettings(true);
    };
    const handleCloseModals = (): void => {
      setShowSettings(false);
      setSettingsInitialSection(undefined);
      setShowProjectMenu(false);
      setShowProjectSelector(false);
      // A name that is being saved keeps its window: it would go on unseen, and its answer too.
      if (namingRef.current) return;
      setProjectNameModalMode(null);
      setProjectNameError(null);
    };
    const handleEscapeKey = (event: KeyboardEvent): void => {
      if (isComposingKey(event)) return;
      if (
        event.key === 'Escape' ||
        event.key === 'Esc' ||
        event.code === 'Escape' ||
        event.keyCode === 27
      ) {
        if (!ownsEscape(event.target)) handleCloseModals();
      }
    };
    window.addEventListener('openSettings', handleOpenSettings);
    window.addEventListener('closeModals', handleCloseModals);
    window.addEventListener('keydown', handleEscapeKey, true);

    return () => {
      window.removeEventListener('openSettings', handleOpenSettings);
      window.removeEventListener('closeModals', handleCloseModals);
      window.removeEventListener('keydown', handleEscapeKey, true);
    };
  }, []);

  // Funnel event: fire once per session the first time the signup gate becomes
  // visible. Without this, we can't measure "gate shown → login started"
  // conversion — only "login started → success". The variant separates true
  // top-of-funnel gates from re-auth gates.
  const signupGateLoggedRef = useRef(false);
  useEffect(() => {
    if (showSignupGate && !signupGateLoggedRef.current) {
      signupGateLoggedRef.current = true;
      window.electronAPI.analytics
        ?.signupGateShown(isReauth ? 'reauth' : 'signup')
        .catch(() => { /* swallow */ });
    }
  }, [showSignupGate, isReauth]);

  // Funnel event: if the OAuth browser handoff stalls past a threshold, the
  // user likely closed the tab or got distracted. Fires once per stall; resets
  // when isAuthenticating drops back to false.
  useEffect(() => {
    if (!isAuthenticating) return;
    const timer = setTimeout(() => {
      window.electronAPI.analytics?.signupBrowserAbandoned().catch(() => { /* swallow */ });
    }, 60_000);
    return () => clearTimeout(timer);
  }, [isAuthenticating]);

  // "Copy login link" fallback for when the browser never opened. The URL is
  // copied by the main process; we only show feedback. Reset when the
  // authenticating state ends so the next attempt starts fresh.
  const [loginLinkCopied, setLoginLinkCopied] = useState<boolean | 'failed'>(false);
  useEffect(() => {
    if (!isAuthenticating) setLoginLinkCopied(false);
  }, [isAuthenticating]);
  const handleCopyLoginLink = async (): Promise<void> => {
    try {
      const result = await window.electronAPI.auth.copyPendingAuthUrl();
      setLoginLinkCopied(result?.success ? true : 'failed');
    } catch (error) {
      console.warn('[WorkstationPage] Copy login link failed:', error);
      setLoginLinkCopied('failed');
    }
  };

  // Close Project menu on outside click
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent): void => {
      if (projectMenuRef.current && !projectMenuRef.current.contains(event.target as Node)) {
        setShowProjectMenu(false);
      }
    };

    if (showProjectMenu) {
      document.addEventListener('mousedown', handleClickOutside);
      return () => document.removeEventListener('mousedown', handleClickOutside);
    }
  }, [showProjectMenu]);

  // Handler for Project menu - switch to existing project
  const handleSwitchProject = (): void => {
    setShowProjectMenu(false);
    setProjectSelectorMode('switch');
    setShowProjectSelector(true);
  };

  // Handler for creating new project — prompt for a project name first instead of creating "Untitled"
  const handleNewProject = (): void => {
    setShowProjectMenu(false);
    setProjectNameError(null);
    setProjectNameModalMode('create');
  };

  const handleCreateProjectWithName = async (projectName: string): Promise<void> => {
    setProjectNameSubmitting(true);
    setProjectNameError(null);
    try {
      // every New is a core package (binding:newProject accepts { name }).
      const result = await window.electronAPI.binding.newProject({ name: projectName });
      // a core project is created and opened in one step; there is nothing to bind.
      if (result.success && result.kind === 'core') {
        setProjectNameModalMode(null);
        if (isBrowserMode && typeof window !== 'undefined' && window.innerWidth < 640) {
          try { window.localStorage.setItem(MOBILE_VIEW_STORAGE_KEY, 'compose'); } catch { /* ignore */ }
          collapseRow('bottom');
        }
        await refreshState();
        (window as ToastApi).toast?.success('Project Created', result.projectName || projectName);
        return;
      }
      if (result.success) {
        setProjectNameModalMode(null);
        setProjectSelectorMode('bind');
        setShowProjectSelector(true);
        return;
      }
      if (result.cancelled) {
        setProjectNameModalMode(null);
        return;
      }
      const message = result.error || 'The project could not be created.';
      setProjectNameError(message);
      (window as ToastApi).toast?.error('New Project Failed', message);
    } finally {
      setProjectNameSubmitting(false);
    }
  };

  type ToastApi = {
    toast?: {
      success: (title: string, msg?: string, duration?: number) => void;
      error: (title: string, msg?: string, duration?: number) => void;
      warning: (title: string, msg?: string, duration?: number) => void;
    };
  };

  // Shared re-entry guard for Save / Save As: a second ⌘S (or menu click)
  // while a save is running must not queue a second multi-second export.
  const saveGestureInFlightRef = useRef(false);
  // A reply belongs to the committed view that sent it, or the exact copy adopted by Save As.
  const displayed = useRef(boundProject);
  React.useLayoutEffect(() => {
    displayed.current = boundProject;
    return () => { displayed.current = null; };
  }, [boundProject]);
  const showsBinding = (id: string, revision?: string) =>
    displayed.current?.projectId === id && displayed.current.bindingRevision === revision;

  /** Web: the song did not reach the account. It stays until it is read; over a newer version there, Save As is the way out. */
  const savedHereOnly = (message: string, newer?: boolean): void => {
    window.showToast?.({
      type: 'warning', title: 'Saved in this browser only', message, duration: newer ? 0 : 10_000,
      ...(newer ? { action: { label: 'Save As…', onClick: () => { window.dispatchEvent(new CustomEvent('project:save-as-shortcut')); } } } : {}),
    });
  };

  // Handler for Save — writes the current project to its bound .sasproj with no
  // dialog (falls back to Save As if the project has never been saved to a file).
  const handleSaveProject = async (): Promise<void> => {
    setShowProjectMenu(false);
    if (saveGestureInFlightRef.current) return;
    if (!boundProject?.projectId) {
      (window as ToastApi).toast?.warning('No project to save');
      return;
    }
    saveGestureInFlightRef.current = true;
    try {
      const { projectId, bindingRevision } = boundProject;
      const result = bindingRevision === undefined
        ? await window.electronAPI.binding.saveProject(projectId)
        : await window.electronAPI.binding.saveProject(projectId, bindingRevision);
      if (!showsBinding(projectId, bindingRevision)) return;
      if (result.success) {
        // Not both: on a phone only the last of them is seen.
        if (result.accountWarning) savedHereOnly(result.accountWarning, result.accountNewer);
        else (window as ToastApi).toast?.success('Project Saved', `Saved to ${result.filePath}`);
        // the document is saved, but S&S's own working copy wasn't — say so, and what it means.
        if (result.engineSaveWarning) (window as ToastApi).toast?.warning('Working copy not updated', result.engineSaveWarning);
      } else if (result.error && result.error !== 'Save cancelled') {
        (window as ToastApi).toast?.error('Save Failed', result.error);
      }
    } finally {
      saveGestureInFlightRef.current = false;
    }
  };

  // Handler for Save As… — choose a new .sasproj location and bind the project
  // to it (so subsequent Save needs no dialog).
  const handleRenameProject = (): void => {
    setShowProjectMenu(false);
    if (!boundProject?.projectId || !window.electronAPI.binding.renameProject) return;
    setProjectNameError(null);
    setProjectNameModalMode('rename');
  };

  const handleRenameProjectWithName = async (nextName: string): Promise<void> => {
    if (!boundProject?.projectId || !window.electronAPI.binding.renameProject) {
      setProjectNameModalMode(null);
      return;
    }
    if (!nextName || nextName === boundProject.projectName) {
      setProjectNameModalMode(null);
      return;
    }
    setProjectNameSubmitting(true);
    setProjectNameError(null);
    try {
      const result = await window.electronAPI.binding.renameProject(boundProject.projectId, nextName);
      if (result.success) {
        setProjectNameModalMode(null);
        await refreshState();
        (window as ToastApi).toast?.success('Project Renamed', nextName);
      } else if (result.error) {
        setProjectNameError(result.error);
        (window as ToastApi).toast?.error('Rename Failed', result.error);
      }
    } finally {
      setProjectNameSubmitting(false);
    }
  };

  const handleExportSasplayFile = async (): Promise<void> => {
    setShowProjectMenu(false);
    if (!boundProject?.projectId || !window.electronAPI.binding.exportSasplayFile) return;
    const result = await window.electronAPI.binding.exportSasplayFile();
    if (result.success) {
      (window as ToastApi).toast?.success('Exported', result.filePath || 'Downloaded .sasplay file');
    } else if (result.error) {
      (window as ToastApi).toast?.error('Export Failed', result.error);
    }
  };

  const handleExportProjectFile = async (): Promise<void> => {
    setShowProjectMenu(false);
    if (!boundProject?.projectId || !window.electronAPI.binding.exportProjectFile) return;
    const result = await window.electronAPI.binding.exportProjectFile();
    if (result.cancelled) return;
    if (!result.success) {
      (window as ToastApi).toast?.error('Export Failed', result.error ?? 'The project could not be exported.');
      return;
    }
    (window as ToastApi).toast?.success('Project Exported', `Saved as one file: ${result.filePath}`);
    if (result.warnings?.length) (window as ToastApi).toast?.warning('About the exported file', result.warnings.join('\n'));
  };

  const handleSaveProjectAs = async (): Promise<void> => {
    setShowProjectMenu(false);
    if (saveGestureInFlightRef.current) return;
    if (!boundProject?.projectId) {
      (window as ToastApi).toast?.warning('No project to save');
      return;
    }
    saveGestureInFlightRef.current = true;
    try {
      const { projectId, bindingRevision } = boundProject;
      const result = await keepingWords(() => (bindingRevision === undefined
        ? window.electronAPI.binding.saveProjectAs(projectId)
        : window.electronAPI.binding.saveProjectAs(projectId, bindingRevision)));
      const relevant = () => showsBinding(projectId, bindingRevision) ||
        (result.success && result.projectId && showsBinding(result.projectId, result.bindingRevision)); // the Web has no revisions
      if (!relevant() || result.cancelled) return;
      if (result.success) {
        // Save As renames the project to match the file — pull the new name into
        // the "Current Project" header immediately rather than waiting for a poll.
        await refreshState();
        if (!relevant()) return;
        if (result.accountWarning) savedHereOnly(result.accountWarning, result.accountNewer);
        else (window as ToastApi).toast?.success('Project Saved', result.replaced
          ? `Saved to ${result.filePath}, replacing the project that was there`
          : `Saved to ${result.filePath}`);
        // the document is saved, but S&S's own working copy wasn't — say so, and what it means.
        if (result.engineSaveWarning) (window as ToastApi).toast?.warning('Working copy not updated', result.engineSaveWarning);
      } else if (result.error && result.error !== 'Save cancelled') {
        (window as ToastApi).toast?.error('Save Failed', result.error);
      }
    } finally {
      saveGestureInFlightRef.current = false;
    }
  };

  const closeSetAside = useCallback((): void => setShowSetAside(false), []);

  // a core project's "Empty set-aside edits…": main asks the confirm (naming files and bytes) and
  // empties the trash only on a yes; every refusal comes back in words.
  const handleEmptyCoreTrash = async (): Promise<void> => {
    setShowProjectMenu(false);
    if (boundProject?.kind !== 'core') return;
    const result = await window.electronAPI.binding.emptyCoreProjectTrash();
    if (result.cancelled) return;
    if (result.success) (window as ToastApi).toast?.success('Set-aside edits emptied', result.userMessage);
    else (window as ToastApi).toast?.warning('Trash not emptied', result.userMessage);
    await refreshState();
  };

  // the plugin host line's Restart (never forced): the outcome in the usual toasts, then the line re-read.
  const handleRestartPluginHost = async (): Promise<void> => {
    const result = await window.electronAPI.binding.restartCorePluginHost();
    if (result.success) (window as ToastApi).toast?.success('Plugins', result.userMessage);
    else (window as ToastApi).toast?.warning('Plugins not restarted', result.userMessage);
    await refreshState({ quiet: true });
  };

  // Handler for Open… — opens a .sasproj. Switches to a project this machine
  // already has (recognized by document id) or imports it fresh; no duplicates.
  const handleOpenProject = async (what?: 'file'): Promise<void> => {
    setShowProjectMenu(false);
    let result;
    try {
      result = await window.electronAPI.binding.openProjectFile(what);
    } catch (err) {
      result = { success: false as const, error: err instanceof Error ? err.message : 'The project did not open. Try again.' };
    }
    if (result.success && result.projectId) {
      const title = result.outcome === 'imported' ? 'Project Imported' : 'Project Opened';
      (window as ToastApi).toast?.success(title, result.projectName || 'Project ready');
      if (result.missingPlugins && result.missingPlugins.length > 0) {
        const names = result.missingPlugins.map((p) => p.displayName).join(', ');
        (window as ToastApi).toast?.warning(
          `Opened with ${result.missingPlugins.length} missing plugin(s)`,
          names
        );
      }
      // Trigger track reload for the now-active project (both outcomes).
      handleProjectSwitched(result.projectId);
    } else if (!result.success && result.error !== 'Open cancelled') {
      (window as ToastApi).toast?.error('Open Failed', result.error || 'The project did not open. Try again.', 0); // it may say what to do: until closed
      // Only a successful binding read can tell us whether rollback restored the old project.
      await refreshState({ quiet: true }).catch(err => console.warn('[Workstation] Binding refresh failed', err));
    }
  };

  // Handler for "Export to Ableton" — writes a WAV + MIDI + scene.json bundle for
  // the whole project (one Session row per scene) for the sas-ableton-extension.
  const handleExportProjectToAbleton = async (): Promise<void> => {
    setShowProjectMenu(false);
    if (!boundProject?.projectId) {
      (window as ToastApi).toast?.error('Export Failed', 'No project is open');
      return;
    }
    const result = await window.electronAPI.binding.exportProjectToAbleton(boundProject.projectId);
    if (result.canceled) return;
    if (result.success) {
      const scenes = result.sceneCount ?? 0;
      const said = abletonSent(`${scenes} scene${scenes === 1 ? '' : 's'}`, result);
      (window as ToastApi).toast?.[said.type](said.title, said.message, said.duration);
    } else {
      (window as ToastApi).toast?.error('Ableton Export Failed', result.error || '');
    }
  };

  // Handler for project switch - triggers immediate track reload
  const handleProjectSwitched = (projectId: string): void => {
    console.log('[WorkstationPage] Project switched, triggering track reload for:', projectId);
    // Emit custom event that LoopWorkstation listens for
    window.dispatchEvent(new CustomEvent('projectSwitched', { detail: { projectId } }));
  };

  // Wire the ⌘S / ⇧⌘S / ⌘O accelerators (dispatched by useKeyboardShortcuts)
  // to the document handlers. Re-subscribe when the bound project changes so
  // the handler closures never capture a stale projectId.
  useEffect(() => {
    const onSave = (): void => { void handleSaveProject(); };
    const onSaveAs = (): void => { void handleSaveProjectAs(); };
    const onOpen = (): void => {
      if (isBrowserMode) handleSwitchProject();
      else void handleOpenProject();
    };
    window.addEventListener('project:save-shortcut', onSave);
    window.addEventListener('project:save-as-shortcut', onSaveAs);
    window.addEventListener('project:open-shortcut', onOpen);
    return () => {
      window.removeEventListener('project:save-shortcut', onSave);
      window.removeEventListener('project:save-as-shortcut', onSaveAs);
      window.removeEventListener('project:open-shortcut', onOpen);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boundProject?.projectId, boundProject?.bindingRevision]);

  // Show binding modal when binding action is required. sign-in comes first — while the signup
  // gate is up the Project Selector waits behind it (it used to sit on top, so a first run went
  // "Continue to sign in" → "Select a Project" and the account flow only after "Create a new project").
  const showBindingModal = !canOperate && state !== 'BOUND_CONNECTED' && !showSignupGate;

  return (
    <>
      {/* Global "Export to Ableton" progress banner (render-lock driven). */}
      <AbletonExportProgressBanner />

      {/* Blocking "Saving Project…" modal while a .sas write is in flight. */}
      <ProjectSaveProgressModal />

      {/* Binding Modal - blocks workstation access when binding is required */}
      {showBindingModal && <ProjectBindingModal />}

      {/* Modals */}
      {showSettings && (
        <Settings isOpen={showSettings} onClose={handleCloseSettings} initialSection={settingsInitialSection} />
      )}
      {/* App-level sample-import wizard — opens on host.openSampleImportWizard(kind) */}
      <UserSampleImportWizard />
      {showProjectSelector && (
        <div className="binding-modal-overlay" role="dialog" aria-modal="true" aria-label="Projects" data-testid="project-list-dialog">
          <div
            className="absolute inset-0 pointer-events-none"
            style={{
              backgroundImage: (getBackgroundStyle('project-selector') as Record<string, string>)['--arcane-bg'] ?? 'none',
              backgroundSize: 'cover',
              backgroundPosition: 'center',
              backgroundRepeat: 'no-repeat',
              opacity: 0.12,
            }}
          />
          <DialogPanel className="binding-modal sas-modal-frame">
            <ProjectSelector
              mode={projectSelectorMode}
              onProjectBound={() => setShowProjectSelector(false)}
              onCancel={() => setShowProjectSelector(false)}
              onProjectSwitched={handleProjectSwitched}
            />
          </DialogPanel>
        </div>
      )}
      {showSetAside && boundProject?.kind === 'core' && <SetAsideModal key={boundProject.projectId} onClose={closeSetAside} />}
      <ProjectNameModal
        isOpen={projectNameModalMode !== null}
        mode={projectNameModalMode ?? 'create'}
        initialName={projectNameModalMode === 'rename' ? (boundProject?.projectName ?? '') : ''}
        isSubmitting={projectNameSubmitting}
        error={projectNameError}
        onCancel={() => {
          if (!projectNameSubmitting) {
            setProjectNameModalMode(null);
            setProjectNameError(null);
          }
        }}
        onSubmit={(enteredName) =>
          projectNameModalMode === 'rename'
            ? handleRenameProjectWithName(enteredName)
            : handleCreateProjectWithName(enteredName)
        }
      />
      <KeyboardShortcuts />

      {/* Main layout */}
      <div
        className="flex flex-col h-full overflow-hidden"
        aria-hidden={showSignupGate || undefined}
        // Prevent pointer/keyboard leaks into background workstation while modal is open.
        ref={(el) => {
          if (!el) return;
          if (showSignupGate) el.setAttribute('inert', '');
          else el.removeAttribute('inert');
        }}
      >
        {/* Shared Status bar */}
        <div className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-1.5 bg-sas-panel px-2 sm:px-4 py-1.5 sm:py-1.5 border-b border-sas-border flex-shrink-0 min-w-0">
          <div className="flex items-center gap-1 sm:gap-2 min-w-0">
            {/* Project Menu */}
            <div className="relative" ref={projectMenuRef}>
              <button
                onClick={() => setShowProjectMenu(!showProjectMenu)}
                className="px-2 sm:px-2.5 py-1 text-xs sm:text-xs font-mono text-sas-muted hover:text-sas-text hover:bg-sas-panel-alt border border-transparent hover:border-sas-border/80 rounded transition-colors flex items-center gap-1.5"
                title="Project options"
              >
                <svg className="w-3.5 h-3.5 text-sas-brass/90" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z" />
                </svg>
                {isDocumentDirty && boundProject?.projectId && (
                  <span
                    className="text-sas-brass leading-none"
                    title="Unsaved changes — not yet written to the .sas file"
                  >
                    ●
                  </span>
                )}
                Project
                <svg className="w-3 h-3" fill="currentColor" viewBox="0 0 20 20">
                  <path fillRule="evenodd" d="M5.293 7.293a1 1 0 011.414 0L10 10.586l3.293-3.293a1 1 0 111.414 1.414l-4 4a1 1 0 01-1.414 0l-4-4a1 1 0 010-1.414z" clipRule="evenodd" />
                </svg>
              </button>

              {/* Project Dropdown Menu */}
              {showProjectMenu && (
                <div className="absolute left-0 top-full mt-1.5 w-56 sas-modal-frame rounded-md z-50 overflow-hidden">
                  {/* Current Project Info */}
                  <div className="p-3 border-b border-sas-border/80 bg-sas-bg/35">
                    <div className="text-[10px] text-sas-muted uppercase tracking-wider">Current Project</div>
                    <div className="text-xs text-sas-text font-mono truncate">
                      {isDocumentDirty && boundProject?.projectId && (
                        <span className="text-sas-brass mr-1" title="Unsaved changes">●</span>
                      )}
                      {boundProject?.projectName || 'None'}
                      {isDocumentDirty && boundProject?.projectId && boundProject?.kind !== 'core' && (
                        <span className="text-sas-muted ml-1">— Edited</span>
                      )}
                    </div>
                    {boundProject?.projectId && (
                      <div className="flex items-center gap-1.5 mt-1">
                        <span
                          data-testid="project-origin-badge"
                          className={`text-[9px] uppercase tracking-wider px-1.5 py-0.5 rounded-sm border font-mono ${
                            isBrowserMode && boundProject.origin === 'cloud'
                              ? 'text-sas-jade border-sas-jade/40 bg-sas-jade/10'
                              : 'text-sas-muted border-sas-border bg-sas-panel-alt'
                          }`}
                        >
                          {isBrowserMode && boundProject.origin === 'cloud' ? 'Cloud' : 'Local'}
                        </span>
                        {typeof boundProject.formatVersion === 'number' && (
                          <span
                            data-testid="project-format-badge"
                            className="text-[9px] px-1 py-0.5 rounded-sm border border-sas-border text-sas-muted font-mono"
                          >
                            v{boundProject.formatVersion}
                          </span>
                        )}
                      </div>
                    )}
                    {/*  (doc 12 §2.2 Notices): a core project's read-only / unsaved-edits banner. */}
                    {boundProject?.kind === 'core' && boundProject.banner && (
                      <div
                        className={`text-[10px] mt-1 ${boundProject.banner.severity === 'error' ? 'text-sas-danger' : 'text-sas-brass'}`}
                        title={boundProject.banner.message}
                      >
                        {boundProject.banner.title}
                      </div>
                    )}
                    {/* what plays differently from the document now (a plugin bypassed or silent, samples silent live). */}
                    {boundProject?.kind === 'core' && boundProject.playback && (
                      <div className="text-[10px] mt-1 text-sas-brass" title={boundProject.playback.message} data-testid="core-playback-notice">
                        {boundProject.playback.title}
                      </div>
                    )}
                    {/* the engine core's plugin host is down or restarting; Restart when a restart can help. */}
                    {boundProject?.kind === 'core' && boundProject.pluginHost && (
                      <div
                        className={`text-[10px] mt-1 ${boundProject.pluginHost.severity === 'error' ? 'text-sas-danger' : 'text-sas-brass'}`}
                        title={boundProject.pluginHost.message}
                        data-testid="core-plugin-host-notice"
                      >
                        {boundProject.pluginHost.title}
                        {boundProject.pluginHost.restartHelps && (
                          <button
                            type="button"
                            className="ml-2 underline hover:text-sas-text"
                            data-testid="core-plugin-host-restart"
                            onClick={() => {
                              void handleRestartPluginHost();
                            }}
                          >
                            Restart
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Menu Options */}
                  <button
                    onClick={handleSaveProject}
                    disabled={!boundProject?.projectId}
                    className="w-full text-left px-3 py-2 text-xs text-sas-text hover:bg-sas-panel-alt transition-colors font-mono disabled:text-sas-muted disabled:cursor-not-allowed"
                    title={`Save (${MOD}S)`}
                  >
                    Save
                  </button>
                  <button
                    onClick={handleSaveProjectAs}
                    disabled={!boundProject?.projectId}
                    className="w-full text-left px-3 py-2 text-xs text-sas-text hover:bg-sas-panel-alt transition-colors font-mono disabled:text-sas-muted disabled:cursor-not-allowed"
                    title={`Save As… (${SHIFT_MOD}S)`}
                  >
                    Save As...
                  </button>
                  {isBrowserMode ? (
                    <>
                      <button
                        onClick={() => void handleRenameProject()}
                        disabled={!boundProject?.projectId}
                        data-testid="project-menu-rename"
                        className="w-full text-left px-3 py-2 text-xs text-sas-text hover:bg-sas-panel-alt transition-colors font-mono disabled:text-sas-muted disabled:cursor-not-allowed"
                        title="Rename this project"
                      >
                        Rename...
                      </button>
                      <button
                        onClick={handleSwitchProject}
                        data-testid="project-menu-open"
                        className="w-full text-left px-3 py-2 text-xs text-sas-text hover:bg-sas-panel-alt transition-colors font-mono"
                        title={`Open saved project (${MOD}O)`}
                      >
                        Open...
                      </button>
                      <button
                        onClick={() => void handleExportSasplayFile()}
                        disabled={!boundProject?.projectId}
                        data-testid="project-menu-export-sasplay"
                        className="w-full text-left px-3 py-2 text-xs text-sas-text hover:bg-sas-panel-alt transition-colors font-mono disabled:text-sas-muted disabled:cursor-not-allowed"
                        title="Download a portable .sasplay backup"
                      >
                        Export .sasplay file...
                      </button>
                      <button
                        onClick={() => void handleOpenProject()}
                        data-testid="project-menu-import-sasplay"
                        className="w-full text-left px-3 py-2 text-xs text-sas-text hover:bg-sas-panel-alt transition-colors font-mono"
                        title="Import a .sasplay file from your device"
                      >
                        Import .sasplay file...
                      </button>
                      <OpensWhat className="px-3 pb-2" />
                    </>
                  ) : (
                    <>
                      <button
                        onClick={() => void handleOpenProject()}
                        className="w-full text-left px-3 py-2 text-xs text-sas-text hover:bg-sas-panel-alt transition-colors font-mono"
                        title={`Open… (${MOD}O)`}
                      >
                        Open...
                      </button>
                      {!IS_MAC && (
                        <button
                          onClick={() => void handleOpenProject('file')}
                          data-testid="project-menu-open-file"
                          className="w-full text-left px-3 py-2 text-xs text-sas-text hover:bg-sas-panel-alt transition-colors font-mono"
                          title="Open a project that was exported as one file (.zip), or a song from Web Lab (.sasplay)"
                        >
                          Open a File...
                        </button>
                      )}
                    </>
                  )}
                  {!isBrowserMode && (
                    <button
                      onClick={(): void => void handleExportProjectFile()}
                      disabled={!boundProject?.projectId}
                      data-testid="project-menu-export-file"
                      className="w-full text-left px-3 py-2 text-xs text-sas-text hover:bg-sas-panel-alt transition-colors font-mono disabled:text-sas-muted disabled:cursor-not-allowed"
                      title="The whole project, its sounds included, as one file to keep or send"
                    >
                      Export as One File...
                    </button>
                  )}
                  {boundProject?.kind === 'core' && boundProject.setAside && (
                    <button
                      onClick={(): void => { setShowProjectMenu(false); setShowSetAside(true); }}
                      data-testid="project-menu-set-aside"
                      className="w-full text-left px-3 py-2 text-xs text-sas-text hover:bg-sas-panel-alt transition-colors font-mono"
                      title="Edits that were set aside because a file was missing: see them, and bring them back"
                    >
                      Bring back set-aside edits...
                    </button>
                  )}
                  {/* core projects only, and only when something is set aside or the trash is large. */}
                  {boundProject?.kind === 'core' && boundProject.emptyTrash && (
                    <button
                      onClick={(): void => void handleEmptyCoreTrash()}
                      disabled={!boundProject.emptyTrash.available}
                      data-testid="project-menu-empty-trash"
                      className="w-full text-left px-3 py-2 text-xs text-sas-text hover:bg-sas-panel-alt transition-colors font-mono disabled:text-sas-muted disabled:cursor-not-allowed"
                      title={boundProject.emptyTrash.text}
                    >
                      Empty set-aside edits...
                    </button>
                  )}
                  {!isBrowserMode && (
                    <>
                      <div className="border-t border-sas-border" />
                      <button
                        onClick={handleExportProjectToAbleton}
                        disabled={!boundProject?.projectId}
                        className="w-full text-left px-3 py-2 text-xs text-sas-text hover:bg-sas-panel-alt transition-colors font-mono disabled:text-sas-muted disabled:cursor-not-allowed"
                        title="Export all scenes to Ableton (audio + MIDI)"
                      >
                        Export to Ableton...
                      </button>
                    </>
                  )}
                  <div className="border-t border-sas-border" />
                  {!isBrowserMode && (
                    <button
                      onClick={handleSwitchProject}
                      className="w-full text-left px-3 py-2 text-xs text-sas-text hover:bg-sas-panel-alt transition-colors font-mono"
                    >
                      Switch Project...
                    </button>
                  )}
                  <button
                    onClick={(): void => handleNewProject()}
                    data-testid="project-menu-new"
                    className="w-full text-left px-3 py-2 text-xs text-sas-text hover:bg-sas-panel-alt transition-colors font-mono"
                  >
                    New Project...
                  </button>
                </div>
              )}
            </div>

            {/* Settings button */}
            <button
              onClick={() => setShowSettings(true)}
              className="px-2 sm:px-2.5 py-1 text-xs font-mono text-sas-muted hover:text-sas-text hover:bg-sas-panel-alt border border-transparent hover:border-sas-border/80 rounded transition-colors flex items-center"
              title="Settings"
              aria-label="Settings"
            >
              <svg className="w-3.5 h-3.5 inline-block sm:mr-1.5 text-sas-muted" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 6V4m0 2a2 2 0 100 4m0-4a2 2 0 110 4m-6 8a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4m6 6v10m6-2a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4" />
              </svg>
              <span className="hidden sm:inline">Settings</span>
            </button>

            {/* Undo / Redo. Executed in LoopWorkstation via these events. */}
            <button
              onClick={() => window.dispatchEvent(new CustomEvent('edit:undo'))}
              disabled={!canUndo}
              className="px-1.5 sm:px-2 py-1 text-xs font-mono text-sas-muted hover:text-sas-text hover:bg-sas-panel-alt border border-transparent hover:border-sas-border/80 rounded transition-colors disabled:text-sas-muted/35 disabled:hover:bg-transparent disabled:hover:border-transparent disabled:cursor-not-allowed"
              title={canUndo ? `Undo (${MOD}Z)` : `Nothing to undo.${olderGone ? ` ${olderGone}` : ''}`}
              aria-label={`Undo (${MOD}Z)`}
            >
              ↶<span className="hidden sm:inline"> Undo</span>
            </button>
            <button
              onClick={() => window.dispatchEvent(new CustomEvent('edit:redo'))}
              disabled={!canRedo}
              className="px-1.5 sm:px-2 py-1 text-xs font-mono text-sas-muted hover:text-sas-text hover:bg-sas-panel-alt border border-transparent hover:border-sas-border/80 rounded transition-colors disabled:text-sas-muted/35 disabled:hover:bg-transparent disabled:hover:border-transparent disabled:cursor-not-allowed"
              title={canRedo ? `Redo (${SHIFT_MOD}Z)` : 'Nothing to redo.'}
              aria-label={`Redo (${SHIFT_MOD}Z)`}
            >
              ↷<span className="hidden sm:inline"> Redo</span>
            </button>
            <button
              type="button"
              data-testid="mobile-transitions-btn"
              onClick={openMobileTransitions}
              aria-pressed={rows.collapsed === 'top'}
              aria-label={rows.collapsed === 'top' ? 'Back to Compose' : (isBrowserMode ? 'Transitions & Publish' : 'Transitions')}
              title={rows.collapsed === 'top' ? 'Back to Compose' : (isBrowserMode ? 'Transitions & Publish' : 'Transitions')}
              className={`sm:hidden px-1.5 py-1 text-sm rounded border transition-colors flex items-center justify-center ${
                rows.collapsed === 'top'
                  ? 'text-sas-accent bg-sas-accent/10 border-sas-accent/50'
                  : 'text-sas-muted border-transparent hover:text-sas-text hover:bg-sas-panel-alt'
              }`}
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7h12m0 0l-4-4m4 4l-4 4m0 6H4m0 0l4 4m-4-4l4-4" />
              </svg>
            </button>
          </div>
          <div className="flex items-center flex-shrink-0 ml-auto">
            <ConnectionStatus onOpenAgentWorkflows={() => { setSettingsInitialSection('AI Agent Workflows'); setShowSettings(true); }} />
          </div>
        </div>

        {/* Two rows (D10, ): the composition on top, the local
            arrangement editor at the bottom. Arrange mode gives the editor the
            larger share; the composition stays fully usable above it. */}
        <DeckProvider playbackOwner={boundProject?.playbackOwner} documentOwner={boundProject ? JSON.stringify([boundProject.projectId, boundProject.documentId]) : null}>
          <UIOrchestratorProvider>
          <DeckRows
            layout={rows}
            top={(toggle) => <LoopWorkstation deckId="left" expandButton={toggle} visible={rows.collapsed !== 'top'} onOpenTransitions={openMobileTransitions} />}
            bottom={(toggle) => (
              /* The local arrangement editor; the cloud Arranger is its Cloud tab. */
              <ArrangementPane
                boundProjectId={boundProject?.projectId ?? null}
                projectLoading={bindingIsLoading}
                onModeChange={onArrangeModeChange}
                onShowComposer={showComposer}
                onShowArranger={showArranger}
                expandButton={toggle}
                tabRequest={arrangerTabRequest}
                cloudPanel={
                  <ArrangerPanel
                    hostSignedIn={!!clerkUser}
                    isAuthenticating={isAuthenticating}
                    onSignIn={startClerkLogin}
                    boundDocumentId={
                      // document_id || id fallback repeated here on purpose: a
                      // freshly-bound getState result may predate the field.
                      boundProject ? boundProject.documentId || boundProject.projectId : null
                    }
                    boundProjectTitle={boundProject?.projectName || null}
                  />
                }
              />
            )}
          />
          </UIOrchestratorProvider>
        </DeckProvider>
      </div>

      {/* Authentication Overlay - blocks app until user signs in.
          Two variants: 'signup' (new user — value props + pricing) and
          'reauth' (expired session — terse "sign back in"). */}
      {showSignupGate && (
        <div
          className="fixed inset-0 sas-modal-backdrop flex items-center justify-center z-50 p-4"
          // readable by ui_view_state (`modals` lists it) — the onboarding step a tool can see.
          data-testid="signup-gate-modal"
          data-variant={isReauth ? 'reauth' : 'signup'}
          role="dialog"
          aria-modal="true"
          aria-label={isReauth ? 'Sign back in' : 'Create your free account'}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (isBrowserMode && e.key === 'Escape') {
              e.preventDefault();
              dismissSignupGate();
            }
          }}
        >
          <div className="relative sas-modal-frame rounded-xl sm:rounded-lg p-7 sm:p-8 max-w-md w-full mx-2 text-center">
            {isBrowserMode && (
              <button
                type="button"
                onClick={dismissSignupGate}
                aria-label="Close sign-in dialog"
                data-testid="signup-gate-close"
                className="absolute top-3.5 right-3.5 w-8 h-8 flex items-center justify-center text-sas-muted hover:text-sas-text hover:bg-sas-panel-alt rounded transition-colors"
              >
                ×
              </button>
            )}
            <div className="mx-auto mb-3 w-12 h-12 rounded-full bg-sas-bg/80 border border-sas-border flex items-center justify-center shadow-[0_0_20px_rgba(224,169,88,0.16)]">
              <ArcaneCrest size={28} />
            </div>
            <div className="text-[10px] font-mono uppercase tracking-[0.22em] text-sas-brass mb-1">
              ✦ Signals &amp; Sorcery Guild
            </div>
            <h2 className="text-sas-text text-xl font-display tracking-wide mb-2">
              {isReauth ? 'Sign back in' : 'Create your free account'}
            </h2>
            <p className="text-sas-muted mb-5 text-xs sm:text-sm leading-relaxed">
              {isReauth
                ? 'Your session expired — sign in to keep composing.'
                : `You're one step away from composing with ${APP_DISPLAY_NAME}.`}
            </p>

            {!isReauth && (
              <>
                {/* Value prop bullets */}
                <ul className="text-left text-xs sm:text-sm text-sas-text space-y-2.5 mb-5 max-w-xs mx-auto bg-sas-bg/55 border border-sas-border/80 rounded-md p-3.5">
                  <li className="flex items-start gap-2.5">
                    <span className="text-sas-brass mt-0.5 leading-none">✦</span>
                    <span>Prompt to layer MIDI</span>
                  </li>
                  <li className="flex items-start gap-2.5">
                    <span className="text-sas-accent mt-0.5 leading-none">✦</span>
                    <span>Prompt to layer Audio &amp; Samples</span>
                  </li>
                  <li className="flex items-start gap-2.5">
                    <span className="text-sas-brass mt-0.5 leading-none">✦</span>
                    <span>Export projects directly into Ableton</span>
                  </li>
                </ul>

                {/* Pricing clarity — the whole point of this overlay refresh */}
                <p className="text-sas-accent text-xs font-mono uppercase tracking-wider mb-5">
                  Free — no credit card required
                </p>
              </>
            )}

            {loginError && (
              <p className="text-sas-danger text-xs mb-4 bg-sas-danger/10 border border-sas-danger/30 rounded px-3 py-2" role="alert" data-testid="signup-gate-login-error">
                {loginError}
              </p>
            )}

            {isAuthenticating ? (
              <div className="space-y-4">
                <div className="flex items-center justify-center gap-2.5 text-sas-text">
                  <ArcaneSpinner size="sm" />
                  <span className="text-xs sm:text-sm">Waiting for browser login...</span>
                </div>
                <p className="text-sas-muted text-xs">
                  Complete login in your browser, then return here.
                </p>
                <div className="flex flex-col items-center gap-2">
                  <button
                    onClick={async () => {
                      // a new Sign in SUPERSEDES the pending one in main (the listener stays up; the
                      // old tab, if it comes back, gets a "replaced" page). No cancel first: the old
                      // attempt resolves AUTH_SUPERSEDED, which the auth state ignores.
                      try {
                        await dispatch(loginWithClerk()).unwrap();
                      } catch (error) {
                        if (error !== LOGIN_SUPERSEDED) {
                          console.error('[WorkstationPage] Re-open login failed:', error);
                        }
                      }
                    }}
                    className="text-sas-accent hover:text-sas-text text-xs underline transition-colors"
                  >
                    Didn&apos;t see the browser? Open again
                  </button>
                  <button
                    onClick={handleCopyLoginLink}
                    className="text-sas-muted hover:text-sas-text text-xs underline transition-colors"
                  >
                    {loginLinkCopied === 'failed'
                      ? 'The link could not be copied. Try again'
                      : loginLinkCopied
                      ? 'Link copied — paste it into any browser'
                      : 'Trouble opening the browser? Copy login link'}
                  </button>
                  <button
                    onClick={async () => {
                      // Real cancel: tell the main process to close the
                      // callback server and reject the token promise,
                      // otherwise port 43110 stays held until the callback
                      // timeout fires.
                      try {
                        await window.electronAPI.auth.clerkCancelLogin();
                      } catch (error) {
                        console.warn('[WorkstationPage] Cancel login failed:', error);
                      }
                      dispatch(cancelLogin());
                    }}
                    className="sas-btn-secondary py-2 px-4 text-sm"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex flex-col items-center gap-3">
                <button
                  onClick={startClerkLogin}
                  className="sas-btn-primary py-3 px-8 w-full max-w-xs"
                  data-testid="signup-gate-primary"
                >
                  {loginError ? 'Try again' : isReauth ? 'Sign in' : 'Create free account'}
                </button>
                {!isReauth && (
                  <button
                    onClick={startClerkLogin}
                    className="text-sas-muted hover:text-sas-text text-xs underline transition-colors"
                  >
                    Already have an account? Sign in
                  </button>
                )}
                {isBrowserMode && (
                  <button
                    type="button"
                    onClick={dismissSignupGate}
                    data-testid="signup-gate-continue-guest"
                    className="sas-btn-secondary py-2 px-4 text-sm"
                  >
                    Continue without an account
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
};

export default WorkstationPage;
