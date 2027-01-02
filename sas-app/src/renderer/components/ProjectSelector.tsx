/**
 * Project Selector Component
 *
 * Displays when SAS needs to select a project:
 * - Shows list of previously opened projects
 * - Allows opening the current audio engine project
 * - Supports removing projects from the list
 *
 * Migration 011: Project Selector feature
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useBinding } from '../contexts/BindingContext';
import { useKeptFocus } from '../hooks/useKeptFocus';
import { SamplePacksDialog } from './SamplePacksDialog';
import { ArcaneSpinner } from './ArcaneSpinner';
import { isBrowserShimActive } from '../services/browserModeAuth';
import { OpensWhat } from './OpensWhat';
import { UnsavedSongDialog } from './UnsavedSongDialog';
import { plainError } from '../../shared/plain-error';

const isMac = (): boolean => navigator.platform.toUpperCase().includes('MAC');

/**
 * Project info from the list API
 */
interface SavedProject {
  id: string;
  name: string;
  /** The project file's path, as binding:listProjects sends it (the legacy column was renamed by migration 020). */
  boundProjectPath?: string;
  updatedAt: string;
  fileExists: boolean;
  /** S-483 (doc 12 §2.5): set when the engine flag is on; absent otherwise (today's list). */
  kind?: 'legacy' | 'core';
  origin?: 'cloud' | 'local';
  formatVersion?: number;
  /** S-483: false when this mode cannot open it (a legacy project under core-only). */
  openable?: boolean;
  refusal?: string;
  /** S-483: the "Legacy engine" chip and its tooltip, on refused legacy rows only (S-906: core rows carry none). */
  engineLabel?: string;
  engineTooltip?: string;
  /** S-483 (red team N9): another listed package holds the same id (a Finder copy, a save-as left behind). */
  duplicateUuid?: boolean;
}

/**
 * Format a date as relative time (e.g., "2 days ago")
 */
function formatRelativeDate(dateString: string): string {
  const date = new Date(dateString);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  // Handle invalid or future dates
  if (isNaN(diffMs) || diffDays < 0) {
    return 'recently';
  }

  if (diffDays === 0) {
    const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
    if (diffHours === 0) {
      const diffMins = Math.floor(diffMs / (1000 * 60));
      return diffMins <= 1 ? 'just now' : `${diffMins} mins ago`;
    }
    return diffHours === 1 ? '1 hour ago' : `${diffHours} hours ago`;
  }
  if (diffDays === 1) return 'yesterday';
  if (diffDays < 7) return `${diffDays} days ago`;
  if (diffDays < 30) {
    const weeks = Math.floor(diffDays / 7);
    return weeks === 1 ? '1 week ago' : `${weeks} weeks ago`;
  }
  if (diffDays < 365) {
    const months = Math.floor(diffDays / 30);
    return months === 1 ? '1 month ago' : `${months} months ago`;
  }
  const years = Math.floor(diffDays / 365);
  return years === 1 ? '1 year ago' : `${years} years ago`;
}

/**
 * Get display name from project path
 */
function getDisplayName(name: string, path?: string): string {
  const projectExtension = /\.(rpp|sas|sasproj|sasproject|tracktionedit)$/i;
  if (name && name !== 'Unknown' && name !== 'Untitled Project') {
    // Strip any file extensions from the name
    return name.replace(projectExtension, '');
  }
  // Extract the filename from the path; with no path (or none usable) the row still shows a clear name.
  const parts = (path ?? '').split(/[/\\]/);
  const filename = parts[parts.length - 1];
  if (!filename) return name || 'Untitled Project';
  return filename.replace(projectExtension, '');
}

let firstSongAsked = false;

interface ProjectSelectorProps {
  /** Callback when a project is successfully opened */
  onProjectBound?: () => void;
  /** Callback when user cancels (only shown when this prop is provided) */
  onCancel?: () => void;
  /** Callback when a project is switched - receives project ID for immediate track loading */
  onProjectSwitched?: (projectId: string) => void;
  /** Mode: 'switch' hides open current option, 'bind' shows Save & Open button */
  mode?: 'switch' | 'bind';
}

/**
 * Project Selector Component
 *
 * Shows when the app needs the user to select or bind a project.
 */
export function ProjectSelector({ onProjectBound, onCancel, onProjectSwitched, mode }: ProjectSelectorProps): React.ReactElement {
  const [projects, setProjects] = useState<SavedProject[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  /** Web: nobody has made a song in this browser yet, so there is nothing to select. */
  const [isFirstVisit, setIsFirstVisit] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const displayedError = openError ?? error;
  /** The project whose open was refused for something that may be over in a moment. */
  const [retryId, setRetryId] = useState<string | null>(null);
  const [openingProjectId, setOpeningProjectId] = useState<string | null>(null);
  const [removingProjectId, setRemovingProjectId] = useState<string | null>(null);
  const [isCreatingNew, setIsCreatingNew] = useState(false);
  const [isOpeningFromDisk, setIsOpeningFromDisk] = useState(false);
  const [isPromptingNewName, setIsPromptingNewName] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const area = useRef<HTMLDivElement>(null);
  useKeptFocus(area);
  const [renamingProjectId, setRenamingProjectId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  // ONE project transition at a time. While an open (row click / from disk) or
  // a create is in flight, EVERY row, the remove buttons, both action buttons
  // and Cancel are disabled — previously only the clicked row was, so a second
  // open mid-load interleaved with (and overwrote) the first (2026-08-30). The
  // main process refuses a concurrent request as well (project-transition-
  // guard); this keeps the user from ever sending one.
  const isTransitioning = openingProjectId !== null || isOpeningFromDisk || isCreatingNew;

  const { boundProject, refreshState } = useBinding();

  // Determine if we're in "switch mode" (switching between projects)
  // vs "bind mode" (binding to current project)
  const isSwitchMode = mode === 'switch';

  /**
   * Load the list of previously bound projects
   */
  const loadProjects = useCallback(async () => {
    try {
      setIsLoading(true);
      setError(null);
      const result = await window.electronAPI.binding.listProjects();

      if (result.success) {
        setProjects(result.projects || []);
        setIsFirstVisit(result.firstVisit === true);
      } else {
        setError(plainError(result.error, 'The list of projects could not be read. Try again.'));
      }
    } catch (err) {
      console.error('[ProjectSelector] Error loading projects:', err);
      setError(plainError(err));
    } finally {
      setIsLoading(false);
    }
  }, []);

  // Load projects on mount
  useEffect(() => {
    loadProjects();
  }, [loadProjects]);

  // S-483 (re-read S-E): a background rebuild of the core library index found new or changed packages.
  useEffect(() => {
    const off = window.electronAPI.binding.onLibraryChanged?.(() => {
      void loadProjects();
    });
    return () => off?.();
  }, [loadProjects]);

  // A failed replacement may have detached the previous project. Re-read
  // the binding without letting a secondary read or list reload hide the error.
  const reportOpenFailure = async (message: string, tryAgain: string | null = null): Promise<void> => {
    setOpenError(plainError(message));
    setRetryId(tryAgain);
    try {
      await refreshState({ quiet: true });
    } catch (err) {
      console.warn('[ProjectSelector] Unable to refresh after open failure', err);
    }
  };

  /** Web: a song with changes here that are not in the account, which has a newer version. */
  const [unsavedSong, setUnsavedSong] = useState<{ id: string; name: string } | null>(null);

  /**
   * Handle opening a saved project
   */
  const handleOpenProject = async (projectId: string, unsaved?: 'keep' | 'account'): Promise<void> => {
    try {
      setOpeningProjectId(projectId);
      setOpenError(null);
      setError(null);

      const result = await (unsaved ? window.electronAPI.binding.openProject(projectId, unsaved) : window.electronAPI.binding.openProject(projectId));

      if (result.success) {
        // Immediately refresh BindingContext so UI shows correct project name
        await refreshState();

        // Project switch successful - trigger immediate track loading
        if (result.projectId) {
          onProjectSwitched?.(result.projectId);
        }
        // Notify parent that project is bound
        onProjectBound?.();
      } else if (result.unsavedHere) {
        setUnsavedSong({ id: projectId, name: result.unsavedHere.name });
      } else if (result.cancelled) {
        // User cancelled the unsaved-changes prompt — keep the current project.
      } else {
        await reportOpenFailure(result.error || 'The project did not open. Try again.', result.mayWorkLater ? projectId : null);
        if (result.projectNotFound) {
          // Refresh the list to update file existence status
          loadProjects();
        }
      }
    } catch (err) {
      console.error('[ProjectSelector] Error opening project:', err);
      await reportOpenFailure(err instanceof Error ? err.message : 'Unknown error');
    } finally {
      setOpeningProjectId(null);
    }
  };

  /**
   * Handle opening a project from a .sasproj file anywhere on disk.
   *
   * Surfaces the same capability as the in-workstation "Open…" menu item
   * (⌘O): window.electronAPI.binding.openProjectFile() pops a native file
   * picker, then either switches to a project this machine already knows
   * (matched by document id) or imports it fresh — no duplicates. Lets the
   * user reach a .sasproj that isn't in the recent list (a file from a
   * collaborator, an external drive, or another machine) without having to
   * enter the workstation first.
   */
  const handleOpenFromDisk = async (what?: 'file'): Promise<void> => {
    try {
      setIsOpeningFromDisk(true);
      setOpenError(null);
      setError(null);

      const result = await window.electronAPI.binding.openProjectFile(what);

      if (result.success) {
        // Immediately refresh BindingContext so UI shows the correct name
        await refreshState();

        if (result.projectId) {
          onProjectSwitched?.(result.projectId);
        }
        onProjectBound?.();
      } else if (result.error !== 'Open cancelled') {
        // 'Open cancelled' = user dismissed the native dialog — not an error.
        await reportOpenFailure(result.error || 'The project did not open. Try again.', result.mayWorkLater ? result.projectId ?? null : null);
      }
    } catch (err) {
      console.error('[ProjectSelector] Error opening project from disk:', err);
      await reportOpenFailure(err instanceof Error ? err.message : 'Unknown error');
    } finally {
      setIsOpeningFromDisk(false);
    }
  };

  const beginRenameProject = (project: SavedProject, event: React.MouseEvent): void => {
    event.stopPropagation();
    if (!window.electronAPI.binding.renameProject) return;
    setRenamingProjectId(project.id);
    setRenameDraft(getDisplayName(project.name, project.boundProjectPath));
  };

  const submitRenameProject = async (project: SavedProject, event?: React.FormEvent): Promise<void> => {
    event?.preventDefault();
    const renameFn = window.electronAPI.binding.renameProject;
    if (!renameFn) {
      setRenamingProjectId(null);
      return;
    }
    const displayName = getDisplayName(project.name, project.boundProjectPath);
    const nextName = renameDraft.trim();
    if (!nextName || nextName === displayName) {
      setRenamingProjectId(null);
      return;
    }
    try {
      setError(null);
      const result = await renameFn(project.id, nextName);
      if (result.success) {
        setRenamingProjectId(null);
        loadProjects();
        void refreshState({ quiet: true });
      } else {
        setError(plainError(result.error, 'The project was not renamed. Try again.'));
      }
    } catch (err) {
      setError(plainError(err));
    }
  };

  /**
   * Handle removing a project from the list
   */
  const handleRemoveProject = async (projectId: string, event: React.MouseEvent): Promise<void> => {
    event.stopPropagation(); // Don't trigger row click
    const target = projects.find(p => p.id === projectId);
    if (target?.origin === 'cloud' && typeof window.confirm === 'function') {
      const label = getDisplayName(target.name, target.boundProjectPath);
      if (!window.confirm(`Delete "${label}" from your cloud library? This cannot be undone.`)) {
        return;
      }
    }

    try {
      setRemovingProjectId(projectId);
      setOpenError(null);
      setError(null);

      const result = await window.electronAPI.binding.removeProject(projectId);

      if (result.success) {
        // Refresh the list
        loadProjects();
      } else {
        setError(plainError(result.error, 'The project was not removed. Try again.'));
      }
    } catch (err) {
      console.error('[ProjectSelector] Error removing project:', err);
      setError(plainError(err));
    } finally {
      setRemovingProjectId(null);
    }
  };

  /**
   * Handle creating a new project
   * Creates and opens a new-engine project (the core makes its package)
   */
  const handleNewProject = async (options?: { name?: string; firstVisit?: true }): Promise<void> => {
    try {
      setIsCreatingNew(true);
      setOpenError(null);
      setError(null);

      // Step 1: Create new project (S-880 P10b: every New is a core package)
      const result = await window.electronAPI.binding.newProject(options);

      if (!result.success) {
        if (!result.cancelled) await reportOpenFailure(result.error || 'The project was not made. Try again.');
        return;
      }

      setIsPromptingNewName(false);
      setNewProjectName('');

      // S-483 (doc 12 §2.2 New): a core project is created and opened by the engine core, in its own package
      // folder. There is no internal engine file to bind and no Save As to prompt.
      if (result.kind === 'core' && result.projectId) {
        await refreshState();
        onProjectSwitched?.(result.projectId);
        onProjectBound?.();
        return;
      }

      // S-591C: every New is a new-engine project (S-880 P10b); there is no legacy project to bind.
      await reportOpenFailure('The new project could not be opened.');
    } catch (err) {
      console.error('[ProjectSelector] Error creating new project:', err);
      await reportOpenFailure(err instanceof Error ? err.message : 'Unknown error');
    } finally {
      setIsCreatingNew(false);
    }
  };

  // Somebody's first visit opens a new song by itself. Once: when that is refused, the page says why and offers the button.
  useEffect(() => {
    if (!isFirstVisit || isSwitchMode || firstSongAsked) return;
    firstSongAsked = true;
    void handleNewProject({ firstVisit: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isFirstVisit, isSwitchMode]);

  // Filter out the currently bound project when in switch mode
  const currentProjectId = boundProject?.projectId;
  const filteredProjects = isSwitchMode && currentProjectId
    ? projects.filter(p => p.id !== currentProjectId)
    : projects;
  const hasProjects = filteredProjects.length > 0;

  return (
    <div ref={area} className="project-selector relative focus:outline-none" aria-busy={isTransitioning}>
      {onCancel && (
        <button
          type="button"
          onClick={onCancel}
          disabled={isTransitioning}
          aria-label="Close"
          className="absolute top-3.5 right-3.5 w-8 h-8 flex items-center justify-center rounded text-sas-muted hover:text-sas-text hover:bg-sas-panel-alt transition-colors disabled:opacity-40"
        >
          ✕
        </button>
      )}
      {unsavedSong && (
        <UnsavedSongDialog
          name={unsavedSong.name}
          onOpen={(which) => { setUnsavedSong(null); void handleOpenProject(unsavedSong.id, which); }}
          onClose={() => setUnsavedSong(null)}
        />
      )}
      <div className="project-selector-header">
        <div className="text-[10px] font-mono uppercase tracking-[0.22em] text-sas-brass mb-1">
          ✦ Lab Archive
        </div>
        <h2 className="font-display tracking-wide">{isSwitchMode ? 'Switch Project' : 'Select a Project'}</h2>
        <p className="project-selector-message">
          {isSwitchMode
            ? 'Select a different project to open.'
            : 'Select a project to open or create a new one.'}
        </p>
      </div>

      {displayedError && (
        <div className="project-selector-error" role="alert">
          {displayedError}
          {openError && retryId && (
            <button type="button" className="block mt-2 underline" disabled={isTransitioning} onClick={() => void handleOpenProject(retryId)}>
              Try again
            </button>
          )}
        </div>
      )}

      {/* Divider - only show when has projects */}
      {hasProjects && (
        <div className="project-selector-divider">
          <span>Load Existing Project</span>
        </div>
      )}

      {/* Project List */}
      {isLoading ? (
        <div className="project-selector-loading flex flex-col items-center justify-center gap-2">
          <ArcaneSpinner size="md" />
          <span className="text-xs font-mono">Loading projects...</span>
        </div>
      ) : hasProjects ? (
        <div className="project-selector-list">
          {filteredProjects.map((project) => {
            const displayName = getDisplayName(project.name, project.boundProjectPath);
            const isOpening = openingProjectId === project.id;
            const isRemoving = removingProjectId === project.id;
            const isRefused = project.openable === false;
            const isDisabled = !project.fileExists || isTransitioning || isRemoving || isRefused;

            return (
              <div
                key={project.id}
                className={`project-selector-row ${isDisabled && !isOpening ? 'disabled' : ''}`}
              >
                {renamingProjectId === project.id ? (
                  <form
                    onSubmit={(e) => void submitRenameProject(project, e)}
                    className="flex items-center gap-1.5 w-full px-2 py-1"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <input
                      type="text"
                      value={renameDraft}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      autoFocus
                      data-own-escape
                      maxLength={120}
                      data-testid={`project-selector-rename-input-${project.id}`}
                      className="sas-input flex-1 min-w-0 px-2.5 py-1 text-base sm:text-xs font-mono"
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          e.preventDefault();
                          e.stopPropagation();
                          setRenamingProjectId(null);
                        }
                      }}
                    />
                    <button
                      type="submit"
                      disabled={!renameDraft.trim()}
                      className="sas-btn-primary px-2.5 py-1 text-xs font-mono"
                    >
                      Save
                    </button>
                    <button
                      type="button"
                      onClick={() => setRenamingProjectId(null)}
                      className="sas-btn-secondary px-2 py-1 text-xs font-mono"
                    >
                      Back
                    </button>
                  </form>
                ) : (
                  <>
                <button
                  className="project-selector-row-btn"
                  onClick={() => handleOpenProject(project.id)}
                  disabled={isDisabled}
                  title={isRefused ? project.refusal : project.boundProjectPath}
                >
                  <span className="project-icon">📁</span>
                  <span className="project-name">{displayName}</span>
                  {(project.origin === 'cloud' || project.origin === 'local') && (
                    <span
                      data-testid="project-row-origin"
                      className={`text-[9px] uppercase tracking-wider px-1 py-0.5 rounded-sm border font-mono ml-1 ${
                        project.origin === 'cloud'
                          ? 'text-sas-jade border-sas-jade/40 bg-sas-jade/10'
                          : 'text-sas-muted border-sas-border'
                      }`}
                      title={typeof project.formatVersion === 'number' ? `${project.origin === 'cloud' ? 'Cloud' : 'Local'} project (format v${project.formatVersion})` : undefined}
                    >
                      {project.origin === 'cloud' ? 'Cloud' : 'Local'}
                    </span>
                  )}
                  {typeof project.formatVersion === 'number' && (
                    <span className="text-[9px] text-sas-muted border border-sas-border rounded-sm px-1 ml-1 font-mono">
                      v{project.formatVersion}
                    </span>
                  )}
                  {project.kind === 'legacy' && project.engineLabel && (
                    <span
                      className="project-engine-chip text-[10px] text-sas-muted border border-sas-border rounded-sm px-1 ml-1"
                      title={project.engineTooltip}
                    >
                      {project.engineLabel}
                    </span>
                  )}
                  {project.duplicateUuid && (
                    <span
                      className="project-duplicate-chip text-[10px] text-sas-brass border border-sas-border rounded-sm px-1 ml-1"
                      title="Another project folder in this list is a copy of this one. Changes in one do not reach the other."
                    >
                      Copy
                    </span>
                  )}
                  <span className="project-date">{formatRelativeDate(project.updatedAt)}</span>
                  {!project.fileExists && (
                    <span className="project-missing">(File missing)</span>
                  )}
                  {isOpening && (
                    <span className="project-loading">Opening...</span>
                  )}
                </button>
                {isBrowserShimActive(window.electronAPI) && typeof window.electronAPI.binding.renameProject === 'function' && (
                  <button
                    className="project-selector-remove-btn"
                    onClick={(e) => beginRenameProject(project, e)}
                    disabled={isRemoving || isTransitioning}
                    title="Rename project"
                    aria-label={`Rename ${displayName}`}
                  >
                    ✎
                  </button>
                )}
                <button
                  className="project-selector-remove-btn"
                  onClick={(e) => handleRemoveProject(project.id, e)}
                  disabled={isRemoving || isTransitioning}
                  title="Remove from list"
                  aria-label={`Remove ${displayName} from the list`}
                >
                  {isRemoving ? '...' : '×'}
                </button>
                  </>
                )}
              </div>
            );
          })}
        </div>
      ) : isSwitchMode ? (
        <div className="project-selector-empty">
          <p>No other projects available.</p>
          <p>Create a new project to add more.</p>
        </div>
      ) : !boundProject ? (
        <div className="project-selector-empty">
          <p>No saved projects found.</p>
          <p>Create a new project to get started.</p>
        </div>
      ) : null}


      {/* Action buttons — Open from Disk + New Project, stacked vertically.
          Open from Disk shows in both bind and switch modes; New Project is
          hidden in switch mode (you're already in a project). */}
      <div className="project-selector-actions">
        <button
          className="sas-btn-secondary project-selector-action-btn"
          onClick={() => void handleOpenFromDisk()}
          disabled={isTransitioning}
          title={isBrowserShimActive(window.electronAPI) ? 'Open a Web Lab project backup (.sasplay) from your device' : 'Open a .sasproject project from your computer'}
        >
          {isBrowserShimActive(window.electronAPI)
            ? (isOpeningFromDisk ? 'Opening…' : '📂 Open a project backup (.sasplay)…')
            : (isOpeningFromDisk ? 'Opening…' : '📂 Open from Disk…')}
        </button>
        {!isMac() && !isBrowserShimActive(window.electronAPI) && (
          <button
            className="sas-btn-secondary project-selector-action-btn"
            onClick={() => void handleOpenFromDisk('file')}
            disabled={isTransitioning}
            data-testid="project-selector-open-file"
            title="Open a project that was exported as one file (.zip), or a song from Web Lab (.sasplay)"
          >
            📂 Open a File…
          </button>
        )}

        {!isSwitchMode && (
          isPromptingNewName ? (
            <form
              data-testid="project-selector-new-form"
              onSubmit={(e) => {
                e.preventDefault();
                const trimmed = newProjectName.trim();
                if (!trimmed || isTransitioning) return;
                void handleNewProject({ name: trimmed });
              }}
              className="flex flex-col gap-2 p-2.5 rounded-xl sm:rounded-sm border border-sas-accent/50 bg-sas-panel-alt"
            >
              <label
                htmlFor="project-selector-new-name-input"
                className="text-[11px] font-mono uppercase tracking-wider text-sas-muted"
              >
                Project Name
              </label>
              <input
                id="project-selector-new-name-input"
                type="text"
                value={newProjectName}
                onChange={(e) => setNewProjectName(e.target.value)}
                disabled={isTransitioning}
                autoFocus
                data-own-escape
                maxLength={120}
                autoComplete="off"
                placeholder="e.g. Midnight Acid, Velvet Chords…"
                data-testid="project-selector-new-name-input"
                className="sas-input w-full px-3 py-2 text-base sm:text-xs font-mono rounded-lg sm:rounded-sm"
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && !isTransitioning) {
                    e.preventDefault();
                    e.stopPropagation();
                    setIsPromptingNewName(false);
                    setNewProjectName('');
                  }
                }}
              />
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  data-testid="project-selector-new-back"
                  disabled={isTransitioning}
                  onClick={() => {
                    setIsPromptingNewName(false);
                    setNewProjectName('');
                  }}
                  className="sas-btn-secondary px-3 py-1.5 text-xs font-mono"
                >
                  Back
                </button>
                <button
                  type="submit"
                  data-testid="project-selector-create-confirm"
                  disabled={isTransitioning || newProjectName.trim().length === 0}
                  className="sas-btn-primary px-4 py-1.5 text-xs font-mono font-semibold"
                >
                  {isCreatingNew ? 'Creating...' : 'Create New Project'}
                </button>
              </div>
            </form>
          ) : (
            <button
              type="button"
              data-testid="project-selector-new-btn"
              className="sas-btn-secondary project-selector-action-btn"
              onClick={() => {
                setOpenError(null);
                setError(null);
                setNewProjectName('');
                setIsPromptingNewName(true);
              }}
              disabled={isTransitioning}
            >
              {isCreatingNew ? 'Creating...' : '+ New Project'}
            </button>
          )
        )}
        {!isBrowserShimActive(window.electronAPI) && <SamplePacksDialog disabled={isTransitioning} />}
        {isBrowserShimActive(window.electronAPI) && <OpensWhat />}
      </div>

      {/* Cancel button - only shown when opened manually (onCancel provided) */}
      {onCancel && (
        <div className="project-selector-footer">
          <button
            className="sas-btn-secondary"
            onClick={onCancel}
            disabled={isTransitioning}
          >
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}

export default ProjectSelector;
