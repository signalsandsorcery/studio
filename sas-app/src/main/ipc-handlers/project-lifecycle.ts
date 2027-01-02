import { ipcMain, dialog, type BrowserWindow } from 'electron';
import * as fs from 'fs';
import { saveWithoutQuestion, type LostFile } from '../services/lost-files';
import { resolveSaveAsTarget, replaceQuestion, SAVE_AS_DIALOG_PROPERTIES } from '../services/save-as-target';
import * as path from 'path';
// One project transition at a time: open / open-file / new / bind. Every
// handler below that starts one runs inside runExclusiveProjectTransition so a
// second request while the first is still loading gets a structured `busy`
// refusal instead of interleaving with it (defense in depth behind the
// renderer's disabled controls; agent tools share the same guard).
import { getProjectTransitionInProgress, runExclusiveProjectTransition } from '../services/project-transition-guard';
import { captureCoreOperationGuard, composeCoreOperationGuards, CoreOperationCancelledError, currentCoreOperationGuard, runInCoreOperationGuard } from '../services/core-operation-guard';
import { inheritCoreMutationObserver } from '../services/core-mutation-evidence';
// Shared project open/switch flow + lifecycle helpers (Phase 4.1c extraction).
import { switchToProjectById, type ProjectSwitchHooks } from '../services/project-switch-service';
import { DomainEventBus } from '../services/domain-event-bus';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { userEventOptions, userIntentHandler } from '../services/user-intent';
import { currentBindingRevision, getCurrentCoreProject, isCoreProjectClosing, isCoreProjectOpening, isCoreProjectOpenOrOpening, onCoreProjectMoved, onCoreProjectStateChanged } from '../services/core-project-state';
import { endCopy, whileCopying, type SavingState } from '../services/save-as-copy';
import { isCoreProjectId, isLegacyProjectPath, isProjectArchivePath, isSasprojectPath, isWebSongPath, PROJECT_ARCHIVE_EXTENSION, SASPROJECT_EXTENSION, toProjectRef, WEB_SONG_EXTENSION } from '../../shared/types/project-ref';
import { APP_DISPLAY_NAME } from '../../shared/constants/app-display-name';

/**
 * Project-lifecycle IPC handlers (god-file split W8): the binding state the renderer polls (binding:getState /
 * launchProject), the project list and open / new / remove (binding:*), and the project save / save as / open / import
 * handlers (project:*), all over the shared switchToProjectById. S-591C removed the legacy strict-binding handlers
 * (binding:bind / bindWithPath / unbind / getBoundProject) and their state machine: they could only reach the retired
 * music database (D-672).
 */

/** Tells the window that it waits for a project, or for a Save As and how far that is; and that the wait is over. */
const tellWaiting = (mainWindow: BrowserWindow) => (state: SavingState | { loading: boolean }): void => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('project:loadingState', state);
};

/**
 * S-483 (doc 12 §2.2 Save As, core): pick a new `.sasproject` path beside the open package. Re-read S-F: the dialog is
 * shown OUTSIDE the project-transition guard (a user thinking about a name must not hold every project write); only
 * the copy itself is guarded, by the caller.
 */
async function pickCoreSaveAsTarget(
  mainWindow: BrowserWindow, stillCurrent: () => boolean
): Promise<{ ok: true; target: string; replace: boolean } | { ok: false; result: { success: false; error: string; cancelled?: boolean } }> {
  const current = getCurrentCoreProject();
  if (!current) return { ok: false, result: { success: false, error: 'No new-engine project is open.' } };
  const { coreSaveAsRefusal, sanitizeProjectName } = await import('../services/core-project-session');
  if (!stillCurrent()) return { ok: false, result: saveAsProjectChanged };
  // S-572: a read-only state the core never copies is said before the dialog, never after a name was typed.
  const refused = coreSaveAsRefusal();
  if (refused) return { ok: false, result: { success: false, error: refused.error ?? 'Save As is not possible now.' } };
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Save Project As',
    defaultPath: path.join(path.dirname(current.path), `${sanitizeProjectName(`${current.name || 'Untitled'} copy`)}.${SASPROJECT_EXTENSION}`),
    filters: [{ name: `${APP_DISPLAY_NAME} Project`, extensions: [SASPROJECT_EXTENSION] }],
    // Linux asks before it returns a name that exists (macOS and Windows always do).
    properties: [...SAVE_AS_DIALOG_PROPERTIES],
  });
  const cancelled = { ok: false as const, result: { success: false as const, cancelled: true, error: 'Save As cancelled' } };
  if (result.canceled || !result.filePath) return cancelled;
  // C-7 amendment 3: replace is passed only when the user confirmed the exact final path (save-as-target.ts).
  const choice = await resolveSaveAsTarget(result.filePath, {
    // One synchronous lstat (the dialog has just closed): the copy starts in the same turn, as it did before.
    exists: async (target) => {
      try {
        fs.lstatSync(target);
        return true;
      } catch {
        return false;
      }
    },
    confirmReplace: async (target) => {
      const q = replaceQuestion(target);
      const answer = await dialog.showMessageBox(mainWindow, { type: 'warning', message: q.message, detail: q.detail, buttons: q.buttons, defaultId: 1, cancelId: 1 });
      return answer.response === 0;
    },
  });
  if (!choice.ok) return cancelled;
  return { ok: true, target: choice.target, replace: choice.replace };
}

/**
 * The copy at the chosen place. Files that the song needs and that are gone are named in a question: a yes saves
 * without them, at the same place. The question stands outside `copy`, so it holds no write.
 */
async function copyAsking<T extends object>(
  mainWindow: BrowserWindow, copy: (leaveOut: boolean) => Promise<T>
): Promise<T | { success: false; cancelled: true; error: string }> {
  const saved = await copy(false);
  const missing = (saved as { missing?: LostFile[] }).missing;
  if (!missing || missing.length === 0) return saved;
  const { response } = await dialog.showMessageBox(mainWindow, saveWithoutQuestion(missing));
  return response === 0 ? copy(true) : { success: false, cancelled: true, error: 'Save As cancelled' };
}

const saveAsOptions = (replace: boolean, leaveOut: boolean, cancelToken: string): { replace?: true; leaveOut?: true; cancelToken: string } =>
  ({ ...(replace ? { replace } : {}), ...(leaveOut ? { leaveOut } : {}), cancelToken });
/** Ended by the user: nothing was saved, and nothing failed. */
const endedByUser = (saved: { errorCode?: string }): { cancelled?: true } => (saved.errorCode === 'SAVE_AS_CANCELLED' ? { cancelled: true } : {});

/** Save As from the question about unsaved changes: the same file window and the same copy. The caller holds the door. */
export async function saveOpenProjectAs(mainWindow: BrowserWindow): Promise<{ success: boolean; error?: string; cancelled?: boolean }> {
  const uuid = getCurrentCoreProject()?.uuid;
  const picked = await pickCoreSaveAsTarget(mainWindow, () => uuid !== undefined && getCurrentCoreProject()?.uuid === uuid);
  if (!picked.ok) return picked.result;
  const { saveCoreProjectAs } = await import('../services/core-project-session');
  return copyAsking(mainWindow, (leaveOut) => whileCopying(tellWaiting(mainWindow), async (token) => {
    const saved = await saveCoreProjectAs(picked.target, saveAsOptions(picked.replace, leaveOut, token));
    return { ...saved, ...endedByUser(saved) };
  }));
}

/**
 * S-572 (D-452, album safety): a legacy project id while a new-engine project is open or opening is a stale window's
 * or menu's id. The legacy Save / Save As would export that project's .sas and stamp or rename its DB row while the
 * core runs: refused in words, and the legacy body never runs. Null: the save may run.
 */
export function staleLegacySaveRefusal(channel: string, projectId: string): { success: false; error: string } | null {
  if (isCoreProjectId(projectId) || !isCoreProjectOpenOrOpening()) return null;
  console.warn(`[IPC] ${channel} refused: legacy project ${projectId} while a new-engine project is open or opening`);
  return { success: false, error: "This window's project is not the open one, so nothing was saved. Save from the open project." };
}

/** S-591C: the save of a legacy project id with no new-engine project open (none can be open, D-672). */
async function legacySaveRefusal(): Promise<{ success: false; error: string; errorCode: string }> {
  const { REFUSE_LEGACY_IN_CORE_ONLY, LEGACY_PROJECT_REFUSED_CODE } = await import('../services/core-project-session');
  return { success: false, errorCode: LEGACY_PROJECT_REFUSED_CODE, error: REFUSE_LEGACY_IN_CORE_ONLY };
}

const saveAsProjectChanged = { success: false, errorCode: 'PROJECT_CHANGED', error: 'The open project changed. Choose Save As again.' } as const;

export function registerProjectLifecycleHandlers(mainWindow: BrowserWindow): void {
  // Threads handler-scoped state into the shared project-switch service (Phase 4.1c extraction): the renderer spinner.
  const switchHooks: ProjectSwitchHooks = {
    broadcastLoadingState: (loading: boolean) => tellWaiting(mainWindow)({ loading }),
    // S-390: no provenance — the switch service's default is the user's, read through userEventOptions() inside
    // the user intent this handler runs in (or the agent's, during a ui.* command).
  };

  /**
   * The binding state the renderer polls (BindingContext): an open new-engine project answers from its session. With
   * none open the app is unbound: S-591C removed the legacy binding store and its state machine (they could only read
   * the retired music database, D-672).
   */
  ipcMain.handle('binding:getState', async () => {
    try {
      const { getAudioEngineManager } = await import('../services/audio-engine-manager');
      const running = (await getAudioEngineManager().getStatus()).status === 'running';
      // S-483 (doc 12 §2.2): an open core project answers from the session (no engine query, no DB read).
      const coreOpen = getCurrentCoreProject();
      if (coreOpen) {
        const { coreBindingState } = await import('../services/core-project-session');
        return coreBindingState(coreOpen, running);
      }
      return { success: true, state: 'UNBOUND', boundProject: null, engineConnected: running, canOperate: false, requiredAction: 'none' };
    } catch (error: unknown) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  /**
   * The open project in the engine: a new-engine project is already open in the core, so there is nothing to launch.
   * S-591C: with none open there is no bound legacy project to launch (the legacy binding store is retired, D-672).
   */
  ipcMain.handle('binding:launchProject', userIntentHandler('binding:launchProject', async () => {
    const coreOpen = getCurrentCoreProject();
    if (coreOpen) return { success: true, projectPath: coreOpen.path, projectId: coreOpen.id };
    return { success: false, error: 'No project is open.' };
  }));

  // NOTE: The legacy `binding:promptSaveProject` handler was removed. It wrote a
  // bare engine-native file to the user's Documents folder via a save dialog —
  // the only user-facing producer of an engine file. New projects now bind to a
  // hidden internal engine file (see bindWithPath) and the user only ever saves
  // the portable `.sas` document via project:save / project:saveAs.

  // ==========================================
  // Project Selector IPC Handlers
  // ==========================================

  /**
   * Create a new project: a core package in the default folder (the save prompt for the outgoing project first).
   */
  ipcMain.handle('binding:newProject', userIntentHandler('binding:newProject', (_event, options) => {
    const asked = (options as { name?: unknown } | undefined)?.name;
    const name = typeof asked === 'string' && asked.trim() ? asked.trim() : 'Untitled';
    return runExclusiveProjectTransition('new', name, async () => {
    // S-880 P10b: every New makes a core package in the default folder, created and opened by the core (S-483; the
    // renderer skips bindWithPath and Save As for `kind: 'core'`). The agent twins are create_project and
    // project_create_new_engine (project-tools.ts, S-573 / D-475).
    const { promptSaveIfDirty } = await import('../services/save-prompt-service');
    const gate = await promptSaveIfDirty(mainWindow, 'new');
    if (gate === 'cancelled') {
      return { success: false, cancelled: true, error: 'New project cancelled' };
    }
    const { newCoreProject } = await import('../services/core-project-session');
    const created = await newCoreProject({ name }, { broadcastLoadingState: switchHooks.broadcastLoadingState, discardUnsaved: gate === 'discarded' });
    if (!created.success) return { success: false, error: created.error, errorCode: created.errorCode };
    // S-880 P10b LOW-2: the retired legacy-engine New counted project creation; the core New keeps that count.
    // Lazy-require so analytics' electron-store dep stays out of this handler module's load graph in tests;
    // best-effort, never throws.
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      (require('../services/analytics') as typeof import('../services/analytics')).trackProjectCreated();
    } catch {
      /* analytics is best-effort */
    }
    mainWindow?.webContents.send('project:reset');
    DomainEventBus.getInstance().emit(
      makeDomainEvent('project:created', { projectId: created.projectId ?? '', name: created.projectName ?? name }, userEventOptions())
    );
    return { success: true, kind: 'core' as const, projectId: created.projectId, projectPath: created.projectPath, projectName: created.projectName };
    });
  }));

  /**
   * List all projects that have been bound before
   * Returns projects with file existence check
   */
  ipcMain.handle('binding:listProjects', async () => {
    try {
      // S-483 (doc 12 §2.5): the core library's projects. S-591C: no legacy rows (the retired binding store listed
      // none, D-672).
      const { listCoreAwareProjects } = await import('../services/core-project-session');
      return { success: true, projects: listCoreAwareProjects([]) };
    } catch (error: unknown) {
      console.error('[IPC] Error listing projects:', error);
      const errorMessage = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: errorMessage,
        projects: []
      };
    }
  });

  /**
   * Open a specific project (loads via the legacy engine)
   * Sets up binding and loads project data from database
   */

  /**
   * Open a specific project (loads via the legacy engine).
   * Thin wrapper that delegates to the shared project-switch service.
   */
  ipcMain.handle('binding:openProject', userIntentHandler('binding:openProject', (_event, projectId: string) =>
    runExclusiveProjectTransition('open', projectId, async () => {
    // Spinner up at the click, before anything else can take time: the save
    // gate below may wait on an in-flight .sas write and, if the user picks
    // "Save", runs a full document save before the switch even starts.
    // switchToProjectById re-broadcasts `true` at its top (idempotent in the
    // renderer) and owns every `false` from there on.
    switchHooks.broadcastLoadingState?.(true);
    // D-672: a refusal can come before the switch takes over the overlay (a legacy id, LEGACY_REFUSED; a copy
    // being made, CONVERT_RUN_IN_PROGRESS; a core id that is not a package, NOT_A_PACKAGE), so the spinner this
    // handler raised at the click comes down on ANY failed switch (S-871 jest-zero review MED-1), and on a THROW
    // from the save prompt or the switch (S-903 red team NIT: finally). A second `false` is harmless: the renderer
    // treats loadingState as idempotent.
    let opened = false;
    try {
      // Save-changes prompt for the OUTGOING project (user-initiated switch).
      const { promptSaveIfDirty } = await import('../services/save-prompt-service');
      const gate = await promptSaveIfDirty(mainWindow, 'switch');
      if (gate === 'cancelled') {
        return { success: false, cancelled: true, error: 'Switch cancelled' };
      }
      const hooks = { ...switchHooks, discardUnsaved: gate === 'discarded' };
      const ref = toProjectRef(projectId);
      const switched = ref.kind === 'core'
        ? await (await import('../services/cloud-project')).openForPerson(mainWindow, ref.path, hooks, tellWaiting(mainWindow))
        : await switchToProjectById(projectId, hooks);
      opened = switched.success;
      return switched;
    } finally {
      if (!opened) switchHooks.broadcastLoadingState?.(false);
    }
  })));

  // ── Crash recovery ────────────────────────────────────────────────────────
  // When the audio engine auto-restarts after a crash, the fresh process comes up
  // with an empty Untitled Edit. Reload the currently bound project into it so a
  // crash doesn't strand the user with an empty session. Reuses switchToProjectById
  // — the exact same path as binding:openProject — and deliberately does NOT
  // auto-resume playback. Registered once here, where switchToProjectById is in
  // scope; mirrors the setMutationBroadcaster wiring style.
  void import('../services/audio-engine-manager').then(({ getAudioEngineManager }) => {
    getAudioEngineManager().setRecoveryHandler(async () => {
      // S-182: every auto-restart (crash, failed health check, deadlock) — calm, saves held, the
      // project reopened through the open path (engine-recovery.ts).
      const [{ projectBindingService }, { resetLoadToEngineState }, { recoverAfterEngineRestart }, { markEngineLoadFailed }, { showToast }, { arrangeAgainAfterRestart }] =
        await Promise.all([
          import('../../music-engine/services/project-binding-service'),
          import('../setup-handlers'),
          import('../services/engine-recovery'),
          import('../services/engine-save-guard'),
          import('../toast-helper'),
          import('../services/core-arrangement-pane'),
        ]);
      const outcome = await recoverAfterEngineRestart({
        arrangeAgain: arrangeAgainAfterRestart,
        currentProject: () => {
          // S-483: a core project reopens through the same path (`core:<path>` → project.open; the core replays
          // its durable tail, ADR 0006 D5).
          const core = getCurrentCoreProject();
          if (core) return { id: core.id, name: core.name };
          const current = projectBindingService.getCurrentProject();
          return current ? { id: current.id, name: current.name } : null;
        },
        resetLoadToEngineState,
        switchToProject: (projectId: string) => switchToProjectById(projectId, switchHooks),
        // S-483: no save suppression for a core project: the core never writes a half-loaded document.
        suppressSaves: (projectId: string, reason: string): void => {
          if (!isCoreProjectId(projectId)) markEngineLoadFailed(projectId, reason);
        },
        toast: showToast,
      });
      (await import('../services/core-recording-store')).songIsBack();
      return outcome !== 'failed';
    });
  });

  /**
   * Remove a project and all its data from SAS (doesn't delete .sas file on disk).
   * Deletes the project row; ON DELETE CASCADE cleans up scenes, tracks, etc.
   */
  ipcMain.handle('binding:removeProject', userIntentHandler('binding:removeProject', async (_event, projectId: string) => {
    // S-483 (doc 12 §2.2 Remove): a core project leaves the list only; its folder is never touched.
    if (isCoreProjectId(projectId)) {
      const ref = toProjectRef(projectId);
      const { removeCoreProjectFromList } = await import('../services/core-project-session');
      return ref.kind === 'core' ? removeCoreProjectFromList(ref.path) : { success: false, error: 'Not a core project' };
    }
    // S-591C: only new-engine projects are listed (the legacy binding store is retired, D-672).
    const { REFUSE_LEGACY_IN_CORE_ONLY, LEGACY_PROJECT_REFUSED_CODE } = await import('../services/core-project-session');
    return { success: false, errorCode: LEGACY_PROJECT_REFUSED_CODE, error: REFUSE_LEGACY_IN_CORE_ONLY };
  }));
  // ============================================================
  // Project Document model — Save / Save As / Open over the portable `.sas`
  // bundle (migration 067). ⚠️ Extension inversion: the user-facing portable
  // document is `.sas` (a ZIP built by exportProject); the engine's native
  // working file is the HIDDEN one and uses `.sasproj` (see bindWithPath /
  // generateInternalEnginePath). Backwards from intuition, by design.
  // ============================================================

  // All windows share this handler. Reserve only Save As while the user chooses a path.
  let saveAsPending = false;
  ipcMain.handle('project:saveAs', userIntentHandler('project:saveAs', async (_, projectId: string, revision?: string) => {
    try {
      console.log('[IPC] project:saveAs for project:', projectId);
      if (isCoreProjectId(projectId)) {
        if (saveAsPending) return { success: false, busy: true, error: 'Save As is already in progress.' };
        if (revision !== undefined && revision !== currentBindingRevision()) return saveAsProjectChanged;
        const source = getCurrentCoreProject();
        let invalid = false;
        const invalidate = () => { invalid = true; };
        const stillCurrent = () => {
          const live = getCurrentCoreProject();
          return !invalid && !isCoreProjectOpening() && !isCoreProjectClosing() &&
            live !== null && live.id === projectId && live.uuid === source?.uuid;
        };
        if (!stillCurrent()) return saveAsProjectChanged;
        // A close followed by reopening the same path also invalidates the user's choice.
        const offState = onCoreProjectStateChanged(invalidate);
        const offMove = onCoreProjectMoved(invalidate);
        saveAsPending = true;
        try {
          // S-483: the name first, unguarded (re-read S-F); then the copy, which moves the open document, under the
          // project-transition guard (red team S7: no open, new or quit during it).
          const picked = await pickCoreSaveAsTarget(mainWindow, stillCurrent);
          // S-572: every outcome in the log (trial 5 ended at the request line, so nothing said what became of it).
          if (!picked.ok) {
            console.log(`[IPC] project:saveAs (new engine): ${picked.result.cancelled ? 'cancelled at the dialog' : `refused: ${picked.result.error}`}`);
            return picked.result;
          }
          return await copyAsking(mainWindow, (leaveOut) => runExclusiveProjectTransition('save-as', projectId, async () => {
            if (!stillCurrent()) return saveAsProjectChanged;
            return whileCopying(tellWaiting(mainWindow), async (token) => {
              const { saveCoreProjectAs } = await import('../services/core-project-session');
              if (!stillCurrent()) return saveAsProjectChanged;
              const saved = await saveCoreProjectAs(picked.target, saveAsOptions(picked.replace, leaveOut, token));
              console.log(`[IPC] project:saveAs (new engine${picked.replace ? ', replace confirmed' : ''}) → ${saved.success ? `saved ${saved.filePath ?? picked.target}${saved.replaced ? ' (replaced the project there)' : ''}` : `FAILED ${saved.errorCode ?? '?'}: ${saved.error ?? ''}`}`);
              return saved.success
                ? { success: true, filePath: saved.filePath, documentPath: saved.filePath,
                    ...(saved.replaced ? { replaced: true } : {}),
                    ...(saved.bindingRevision && saved.projectId ? { projectId: saved.projectId, bindingRevision: saved.bindingRevision } : {}) }
                : { success: false, error: saved.error, ...endedByUser(saved), ...(saved.missing && !leaveOut ? { missing: saved.missing } : {}) };
            });
          }));
        } finally {
          saveAsPending = false;
          offMove();
          offState();
        }
      }
      // S-591C: a legacy project is never saved (D-672: the app opens none; its store is retired).
      return staleLegacySaveRefusal('project:saveAs', projectId) ?? (await legacySaveRefusal());
    } catch (error: unknown) {
      console.error('[IPC] ❌ project:saveAs error:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }));

  // The project menu's "Export as One File…" (the tool: project_export with a name that ends in .zip). The open project
  // stays open where it is, so no transition is held: the engine makes its copy in one call, and the copy is zipped.
  let exportPending = false;
  ipcMain.handle('project:exportFile', userIntentHandler('project:exportFile', async () => {
    if (exportPending) return { success: false, error: 'The project is being exported already.' };
    exportPending = true;
    try {
      const current = getCurrentCoreProject();
      if (!current) return { success: false, errorCode: 'NO_PROJECT', error: 'No project is open.' };
      const { sanitizeProjectName } = await import('../services/core-project-session');
      const ending = `${SASPROJECT_EXTENSION}.${PROJECT_ARCHIVE_EXTENSION}`;
      const picked = await dialog.showSaveDialog(mainWindow, {
        title: 'Export Project as One File',
        defaultPath: path.join(path.dirname(current.path), `${sanitizeProjectName(current.name || 'Untitled')}.${ending}`),
        filters: [{ name: 'Project file', extensions: [PROJECT_ARCHIVE_EXTENSION] }],
        properties: [...SAVE_AS_DIALOG_PROPERTIES],
      });
      if (picked.canceled || !picked.filePath) return { success: false, cancelled: true, error: 'Export cancelled' };
      if (getCurrentCoreProject()?.uuid !== current.uuid) return { success: false, errorCode: 'PROJECT_CHANGED', error: 'The active project changed. Check the open project before exporting again.' };
      // The dialog asked about the exact name it returned. With an ending added it asked about another one.
      const exact = isProjectArchivePath(picked.filePath);
      const { exportProjectArchive } = await import('../services/project-archive');
      const made = await exportProjectArchive(exact ? picked.filePath : `${picked.filePath}.${ending}`, { replace: exact });
      console.log(`[IPC] project:exportFile → ${made.success ? `${made.bytes ?? '?'} bytes` : `FAILED ${made.errorCode ?? '?'}: ${made.error ?? ''}`}`);
      return made.success
        ? { success: true, filePath: made.filePath, warnings: [...(made.notes ?? []), ...(made.warnings ?? []).map((w) => w.message)] }
        : { success: false, errorCode: made.errorCode, error: made.error };
    } catch (error: unknown) {
      console.error('[IPC] ❌ project:exportFile error:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      exportPending = false;
    }
  }));

  // The Cancel of the window that waits for the copy. It holds nothing and waits for nothing: the Save As it ends does.
  ipcMain.handle('project:cancelSaveAs', async () => {
    const { getSharedEngine } = await import('../../audio-engine/engine-client');
    return endCopy(async (token) => (await getSharedEngine()).coreProjectSaveAsCancel(token));
  });

  // S-527 (Steve, D-400: "Until you empty trash (Recommended)"): the project menu's "Empty set-aside edits…" on a
  // core project: a native confirm naming the files and bytes, then the core's project.emptyTrash. A user-approval
  // channel (no tool reaches it). On a legacy project nothing runs: the menu never shows it.
  ipcMain.handle('coreProject:emptyTrash', userIntentHandler('coreProject:emptyTrash', async () => {
    const { coreEmptyTrashIpc } = await import('../services/core-empty-trash-ipc');
    return coreEmptyTrashIpc((opts) => (mainWindow ? dialog.showMessageBox(mainWindow, opts) : dialog.showMessageBox(opts)));
  }));

  // S-533: the project menu's "Restart plugins" when the engine core's plugin host is down and a restart can help (the
  // header's plugin host line offers it). Never forced: a running host is the core's refusal, told back as words.
  ipcMain.handle('coreProject:restartPluginHost', userIntentHandler('coreProject:restartPluginHost', async () => {
    const { restartPluginHostForUser } = await import('../services/core-plugin-host');
    return restartPluginHostForUser();
  }));

  ipcMain.handle('project:save', userIntentHandler('project:save', async (_, projectId: string, revision?: string) => {
    try {
      console.log('[IPC] project:save for project:', projectId);
      if (isCoreProjectId(projectId)) {
        // project.save commits the engine's current document. Keep the requesting window's
        // owner through the import, engine lookup, queued write and response.
        const source = getCurrentCoreProject();
        if (!source) return { success: false, errorCode: 'NO_PROJECT', error: 'No core project is open.' };
        const changed = { success: false, errorCode: 'PROJECT_CHANGED', error: 'The active project changed. Check the open project before saving again.' };
        if (source.id !== projectId || (revision !== undefined && revision !== currentBindingRevision())) return changed;
        const parent = currentCoreOperationGuard();
        let invalid = false;
        const invalidate = () => { invalid = true; };
        const offState = onCoreProjectStateChanged(invalidate);
        const offMove = onCoreProjectMoved(invalidate);
        try {
          const check = composeCoreOperationGuards(parent, captureCoreOperationGuard(changed.error), () => {
            if (invalid || getProjectTransitionInProgress() || getCurrentCoreProject()?.uuid !== source.uuid) {
              throw new CoreOperationCancelledError(changed.error);
            }
          });
          inheritCoreMutationObserver(parent, check);
          check();
          const { saveCoreProject } = await import('../services/core-project-session');
          check();
          const saved = await runInCoreOperationGuard(check, saveCoreProject);
          check();
          console.log(`[IPC] project:save (new engine) → ${saved.success ? (saved.nothingToSave ? 'nothing to save' : 'saved') : `FAILED ${saved.errorCode ?? '?'}: ${saved.error ?? ''}`}`);
          return saved;
        } catch (err) {
          if (err instanceof CoreOperationCancelledError) return changed;
          throw err;
        } finally {
          offMove();
          offState();
        }
      }
      // S-591C: a legacy project is never saved (D-672: the app opens none; its store is retired).
      return staleLegacySaveRefusal('project:save', projectId) ?? (await legacySaveRefusal());
    } catch (error: unknown) {
      console.error('[IPC] ❌ project:save error:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }));

  // `what` 'file': a project in one file or a song file. Windows and Linux have no window that offers folders and files
  // at once (Electron shows the folders only), so there the menu has an entry for each.
  ipcMain.handle('project:open', userIntentHandler('project:open', (_event, what?: 'file') =>
    runExclusiveProjectTransition('open-file', 'file picker', async () => {
    try {
      console.log('[IPC] project:open');
      // Save-changes prompt for the OUTGOING project before we show the file
      // picker (user-initiated gesture). Cancel aborts the whole open.
      const { promptSaveIfDirty } = await import('../services/save-prompt-service');
      const gate = await promptSaveIfDirty(mainWindow, 'open');
      if (gate === 'cancelled') {
        return { success: false, cancelled: true, error: 'Open cancelled' };
      }
      // Open accepts a .sasproject package (one item where Finder knows the
      // type, else a folder that a person can step into, so directories are selectable and a pick inside one means it) and a song file from the Web; a .sas is listed so the refusal can say why.
      const result = await dialog.showOpenDialog(mainWindow, what === 'file' ? {
        title: 'Open a Project File or Song',
        filters: [{ name: 'Project file or song', extensions: [PROJECT_ARCHIVE_EXTENSION, WEB_SONG_EXTENSION, 'sas'] }],
        properties: ['openFile'],
      } : {
        title: 'Open Project',
        filters: [{ name: `${APP_DISPLAY_NAME} Project`, extensions: [SASPROJECT_EXTENSION, PROJECT_ARCHIVE_EXTENSION, 'sas', WEB_SONG_EXTENSION] }],
        properties: ['openFile', 'openDirectory'],
      });
      if (result.canceled || result.filePaths.length === 0) {
        return { success: false, error: 'Open cancelled' };
      }

      const { pickedProjectPath } = await import('../services/picked-project');
      const sourcePath = await pickedProjectPath(result.filePaths[0]);
      if (isSasprojectPath(sourcePath)) {
        const { coreProjectId } = await import('../../shared/types/project-ref');
        const { openForPerson } = await import('../services/cloud-project');
        const opened = await openForPerson(mainWindow, sourcePath, { ...switchHooks, discardUnsaved: gate === 'discarded' }, tellWaiting(mainWindow));
        if (opened.cancelled) return { success: false, cancelled: true, error: 'Open cancelled' };
        if (!opened.success) return { success: false, error: opened.error, warnings: [], ...(opened.mayWorkLater ? { mayWorkLater: true as const, projectId: coreProjectId(sourcePath) } : {}) };
        return { success: true, kind: 'core' as const, projectId: opened.projectId, projectName: getCurrentCoreProject()?.name, outcome: 'switched' as const, warnings: [] };
      }
      if (isWebSongPath(sourcePath)) {
        // Always a new project: from here on it is the New button's path.
        const { openWebSong } = await import('../services/web-song-open');
        const opened = await openWebSong(sourcePath, { broadcastLoadingState: switchHooks.broadcastLoadingState, discardUnsaved: gate === 'discarded' });
        if (!opened.success) return { success: false, errorCode: opened.errorCode, error: opened.error, warnings: [] };
        mainWindow?.webContents.send('project:reset');
        DomainEventBus.getInstance().emit(
          makeDomainEvent('project:created', { projectId: opened.projectId, name: opened.projectName }, userEventOptions())
        );
        const { toast } = await import('../toast-helper');
        if (opened.warnings.length > 0) toast.warning('Opened as a new project', opened.warnings.join('\n'), 20_000);
        return { success: true, kind: 'core' as const, projectId: opened.projectId, projectName: opened.projectName, outcome: 'imported' as const, warnings: opened.warnings };
      }
      if (isProjectArchivePath(sourcePath)) {
        const { openProjectArchive } = await import('../services/project-archive');
        const opened = await openProjectArchive(sourcePath, { broadcastLoadingState: switchHooks.broadcastLoadingState, discardUnsaved: gate === 'discarded' });
        if (!opened.success) return { success: false, errorCode: opened.errorCode, error: opened.error, warnings: [] };
        const { toast } = await import('../toast-helper');
        if (opened.warnings.length > 0) toast.warning('Opened as a new project', opened.warnings.join('\n'), 20_000);
        return { success: true, kind: 'core' as const, projectId: opened.projectId, projectName: opened.projectName, outcome: 'imported' as const, warnings: opened.warnings };
      }
      // A .sas / .sasproj is refused before it is read; no converter ships. Any other folder or file is no old
      // project, and is not called one (on Windows this window offers folders only, so a wrong one is a slip away).
      const { REFUSE_LEGACY_IN_CORE_ONLY, LEGACY_PROJECT_REFUSED_CODE } = await import('../services/core-project-session');
      if (!isLegacyProjectPath(sourcePath)) {
        return { success: false, errorCode: 'NOT_A_PACKAGE', error: `That is not a ${APP_DISPLAY_NAME} project. Choose a folder whose name ends in .${SASPROJECT_EXTENSION}.`, warnings: [] };
      }
      return { success: false, errorCode: LEGACY_PROJECT_REFUSED_CODE, error: REFUSE_LEGACY_IN_CORE_ONLY, warnings: [] };
    } catch (error: unknown) {
      console.error('[IPC] ❌ project:open error:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  })));
}
