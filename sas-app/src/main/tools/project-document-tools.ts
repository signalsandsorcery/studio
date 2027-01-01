/**
 * Project-document tools (Phase 4.1b) — Save / Save As / Delete for the
 * file-bound `.sasproj` document model. Lane-A wrappers over the SAME
 * services the `project:*` / `binding:*` IPC handlers call (S-591C: the
 * legacy `.sas` export they once shared is deleted; a legacy id is refused).
 *
 * Dialogs stay in the IPC handlers (the UI's Save As flow); the agent
 * passes explicit paths instead. `project_save_as` and `project_delete`
 * are `irreversible: true` (file overwrite outside the sandbox; DB cascade
 * delete) so agent calls go through the approval gate.
 *
 * `project_open` / `project_switch` remain planned — they need the
 * `switchToProjectById` closure extraction (Phase 4.5-class work).
 *
 * S-704 (D-499 headless, plan S-699 §13.4): `project_open` takes the project:open IPC's core fork (a `.sasproject`
 * package opens on the engine core through `switchToProjectById('core:<path>')`), and `project_close` closes the open
 * core project (`closeCoreProject`). S-880 P10b: the engine flag and its `.sasproject` refusal are gone; the core is
 * the only engine.
 */

import { DISCARD_UNSAVED, droppedFields, droppedWords, isUnsavedRefusal, unsavedRefusal } from './leaving-unsaved';
import * as path from 'path';

import type {
  ToolDefinition,
  OperationResult,
} from '../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { mkRemediation } from '../services/next-steps-engine';
import { legacyArrangementRefusal } from './lib/legacy-arrangement-refusal';
import { requireProjectAsync } from './lib/prerequisites';
import { isCoreProjectId, toProjectRef } from '../../shared/types/project-ref';
import { getCurrentCoreProject } from '../services/core-project-state';
import { canonicalPackagePath } from '../library/package-path';
import type { ProjectTransitionBusyResult } from '../services/project-transition-guard';

/**
 * Envelope for a project_switch / project_open refused because another project
 * open / create is still in flight (see project-transition-guard). Retryable
 * once that transition settles — never queue behind it.
 */
function projectTransitionBusyFailure(
  action: 'project_switch' | 'project_open' | 'project_close',
  busy: ProjectTransitionBusyResult
): OperationResult {
  return {
    success: false,
    action,
    message: `${action === 'project_switch' ? 'Switch' : action === 'project_close' ? 'Close' : 'Open'} refused: ${busy.error}`,
    error: busy.code,
    remediation: mkRemediation('concurrent_mutation_rejected', {
      reason: busy.error,
      fix: 'Wait for the in-flight project open/create/close to finish (a few seconds), then retry.',
      retryable: true,
    }),
  };
}

export const project_save: ToolDefinition = {
  name: 'project_save',
  scope: 'project',
  deferLoading: true,
  emits: ['project:saved'],
  cli: {
    command: 'project save',
    examples: ['sas project save'],
  },
  description: `Save the bound project to its .sas document file (the document path it was opened from / last saved to).

WHEN TO USE: "save the project", or after a batch of work the user wants persisted to disk.
INPUTS: none (operates on the bound project).
OUTPUTS: success → { changes: { filePath, warnings } }. Fails with a structured remediation when the project has never been saved to a file — call project_save_as with an explicit outputPath instead.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('project_save');
    if (!projectCheck.ok) return projectCheck.errorResult;
    // S-591C (D-879): no legacy project is ever bound, and on a core project the registry runs this tool's core handler
    // (core/core-api-gap-handlers.ts), so the gate above always answered; the legacy body (the music DB) is gone.
    return legacyArrangementRefusal('project_save');
  },
};

export const project_save_as: ToolDefinition = {
  name: 'project_save_as',
  scope: 'project',
  deferLoading: true,
  irreversible: true,
  emits: ['project:saved', 'project:exported'],
  cli: {
    command: 'project save-as',
    examples: ['sas run project_save_as -p outputPath="~/Documents/MySet.sas"'],
  },
  description: `Save the bound project to an EXPLICIT .sas path, bind the document to that path, and rename the project to the file's basename (standard document-app Save As). May overwrite an existing file — requires user approval.

INPUTS: outputPath (string, required; supports ~; '.sas' appended when missing). replace (boolean, optional): true replaces the project that already exists at outputPath; without it an existing project is kept and the call fails with SAVE_AS_EXISTS. leaveOut (boolean, optional): true saves without files that are gone; without it the call fails with SAVE_AS_SOUNDS_MISSING and names them in changes.missing.
OUTPUTS: success → { changes: { filePath, projectName, warnings, replaced?, fromSession?, leftOut?, undoMissing? } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      outputPath: {
        type: 'string',
        description: 'Destination .sas path (supports ~). Parent directory must exist.',
      },
      replace: {
        type: 'boolean',
        description: 'true: replace the project that already exists at outputPath (it is deleted once the copy is open there). Without it an existing project is never touched and the call fails with SAVE_AS_EXISTS.',
      },
      leaveOut: {
        type: 'boolean',
        description: 'true: save without the files that are missing or damaged in the open project\'s folder. Pass it only after a call failed with SAVE_AS_SOUNDS_MISSING, whose changes.missing says what is lost.',
      },
    },
    required: ['outputPath'],
  },
  async handler(): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('project_save_as');
    if (!projectCheck.ok) return projectCheck.errorResult;
    // S-591C (D-879): no legacy project is ever bound, and on a core project the registry runs this tool's core handler
    // (core/core-api-gap-handlers.ts), so the gate above always answered; the legacy body (the music DB) is gone.
    return legacyArrangementRefusal('project_save_as');
  },
};

/**
 * P4a (S-871, D-681): `project_delete` of a new-engine project. It removes the library-index row only
 * (`removeCoreProjectFromList` → `LibraryIndex.remove`, one SQL DELETE in `<userData>/library.db`); nothing on this path
 * removes, trashes or writes a file of the package (guard: project-delete-core.p4a.test.ts).
 * The open project is removed like any other and STAYS OPEN (#683, Mac A's ruling of 2026-12-22: the tool agrees with
 * the project list's "Remove from list" control, which never refused it): it leaves the list, nothing is closed, and
 * its tracks, its document and its folder are as they were.
 * D-691 ("Remember removals (Recommended)"): the removal is remembered, so the next library rebuild does not list the
 * package again; opening the folder again brings it back.
 */

/** True when `projectId` names the core project open now. */
function isOpenCoreProject(projectId: string): boolean {
  const ref = toProjectRef(projectId);
  if (ref.kind !== 'core') return false;
  const cur = getCurrentCoreProject();
  return cur !== null && (cur.id === projectId || canonicalPackagePath(cur.path) === canonicalPackagePath(ref.path));
}

async function deleteCoreProjectFromList(projectId: string): Promise<OperationResult> {
  const action = 'project_delete';
  const ref = toProjectRef(projectId);
  if (ref.kind !== 'core') return { success: false, action, message: `Not a new-engine project id: ${projectId}`, error: 'invalid_project_id', remediation: mkRemediation('validation_failed', { retryable: false }) };
  const stillOpen = isOpenCoreProject(projectId);
  const { removeCoreProjectFromList } = await import('../services/core-project-session');
  const r = removeCoreProjectFromList(ref.path);
  if (!r.success) {
    return { success: false, action, message: `Could not remove ${ref.path} from the project list: ${r.error ?? 'unknown error'}`, error: 'remove_failed', remediation: mkRemediation('unknown', { retryable: false }) };
  }
  return {
    success: true,
    action,
    message: stillOpen
      ? `Removed "${path.basename(ref.path)}" from the project list. It is still open, and its folder on disk was not touched; opening it again lists it again.`
      : `Removed "${path.basename(ref.path)}" from the project list. Its folder on disk was not touched; open it again to bring it back.`,
    changes: { projectId, kind: 'core', path: ref.path, folderTouched: false, stillOpen },
    events: [makeDomainEvent('project:deleted', { projectId })],
  };
}

export const project_delete: ToolDefinition = {
  name: 'project_delete',
  scope: 'project',
  deferLoading: true,
  irreversible: true,
  emits: ['project:deleted'],
  cli: {
    command: 'project delete',
    examples: ['sas run project_delete -p projectId=<id>'],
  },
  description: `Remove a project from the app's project list. A project made with the new engine (id "core:<path>") leaves the list only: its .sasproject folder on disk is never touched, the removal is remembered (the library rescan at the next launch does not list it again), and it comes back by opening the folder again. A legacy project's DB rows cascade-delete (scenes, tracks, renders); its .sas file on disk is NOT touched. Requires user approval.

INPUTS: projectId (string, required — get it from list_projects). The project that is open now is removed from the list too and stays open.
OUTPUTS: success → { changes: { projectId, kind, folderTouched: false, stillOpen } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      projectId: { type: 'string', description: 'DB id of the project to remove' },
    },
    required: ['projectId'],
  },
  async handler(params): Promise<OperationResult> {
    const projectId = typeof params.projectId === 'string' ? params.projectId : '';
    if (projectId.length === 0) {
      return {
        success: false,
        action: 'project_delete',
        message: "project_delete requires 'projectId' (see list_projects)",
        error: 'missing_project_id',
        remediation: mkRemediation('validation_failed', { retryable: false }),
      };
    }
    // P4a (S-871, D-681 "Remove from list only"): a core project leaves the library list; its folder is never touched.
    if (isCoreProjectId(projectId)) return deleteCoreProjectFromList(projectId);
    // A legacy project's rows were the retired music DB's truth (D-672): never removed. S-591C step 3: the removal tail
    // that ran when the DB was not retired went with ProjectBindingService.removeProjectBinding (the app retires the DB
    // at startup, so it was unreachable).
    const reason = 'legacy projects live in the retired engine\'s music database, which this app does not change';
    return {
      success: false,
      action: 'project_delete',
      message: `Refusing to delete legacy project ${projectId}: ${reason}. Nothing was changed.`,
      error: 'legacy_project_not_deletable',
      remediation: mkRemediation('validation_failed', { reason, fix: 'Pass the id of a project made with the new engine (list_projects).', retryable: false }),
    };
  },
};

export const project_switch: ToolDefinition = {
  name: 'project_switch',
  scope: 'project',
  deferLoading: true,
  emits: ['project:switched'],
  cli: {
    command: 'project switch',
    examples: ['sas run project_switch -p projectId=<id>'],
  },
  description: `Switch the app to another known project by DB id: saves the current project, loads the target into the engine, rebinds, and resyncs track/scene ids. Same battle-tested flow the UI's project list uses.

INPUTS: projectId (string, required — get it from list_projects); discardUnsaved (optional).
OUTPUTS: success → { changes: { projectId, projectPath, dropped? } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      projectId: { type: 'string', description: 'DB id of the project to switch to' },
      discardUnsaved: DISCARD_UNSAVED,
    },
    required: ['projectId'],
  },
  async handler(params): Promise<OperationResult> {
    const projectId = typeof params.projectId === 'string' ? params.projectId : '';
    if (projectId.length === 0) {
      return {
        success: false,
        action: 'project_switch',
        message: "project_switch requires 'projectId' (see list_projects)",
        error: 'missing_project_id',
        remediation: mkRemediation('validation_failed', { retryable: false }),
      };
    }
    try {
      const { switchToProjectById } = await import('../services/project-switch-service');
      const { runExclusiveProjectTransition, isProjectTransitionBusyResult } = await import(
        '../services/project-transition-guard'
      );
      // emitSwitchedEvent:false — the event rides this OperationResult so the
      // registry stamps it with the caller's (agent) provenance exactly once.
      // One project transition at a time — same guard as binding:openProject.
      const result = await runExclusiveProjectTransition('open', projectId, () =>
        switchToProjectById(projectId, { emitSwitchedEvent: false, discardUnsaved: params.discardUnsaved === true })
      );
      if (isProjectTransitionBusyResult(result)) {
        return projectTransitionBusyFailure('project_switch', result);
      }
      if (!result.success) {
        if (isUnsavedRefusal(result.errorCode)) return unsavedRefusal('project_switch', result.error);
        const notFound = result.error === 'Project not found';
        return {
          success: false,
          action: 'project_switch',
          message: `Switch failed: ${result.error ?? 'unknown'}`,
          error: result.error ?? 'switch_failed',
          remediation: mkRemediation(notFound ? 'validation_failed' : 'unknown', {
            retryable: !notFound,
            ...(notFound
              ? { fix: 'Call list_projects and retry with one of the returned ids.' }
              : {}),
          }),
        };
      }
      // The session resolves aliases. Consumers must see the actual bound id.
      const adoptedId = result.projectId ?? projectId;
      return {
        success: true,
        action: 'project_switch',
        message: `Switched to project ${adoptedId}.${droppedWords(result.dropped)}`,
        changes: { projectId: adoptedId, projectPath: result.projectPath ?? '', ...droppedFields(result.dropped) },
        events: [makeDomainEvent('project:switched', { projectId: adoptedId })],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        action: 'project_switch',
        message: `Switch failed: ${msg}`,
        error: msg,
        remediation: mkRemediation('unknown', { retryable: true }),
      };
    }
  },
};

/**
 * S-704: `project_open` of a `.sasproject` package (an absolute path), exactly as the project:open IPC opens one:
 * `switchToProjectById('core:<path>')` in ONE `open-file` transition.
 */
async function openCorePackage(sourcePath: string, discardUnsaved: boolean, copyToLocal: boolean): Promise<OperationResult> {
  const { coreProjectId } = await import('../../shared/types/project-ref');
  const { switchToProjectById } = await import('../services/project-switch-service');
  const { runExclusiveProjectTransition, isProjectTransitionBusyResult } = await import('../services/project-transition-guard');
  const { getCurrentCoreProject } = await import('../services/core-project-state');
  const { openNoticeBanners, modeBanner } = await import('../services/core-project-notices');
  const outcome = await runExclusiveProjectTransition('open-file', sourcePath, async (): Promise<OperationResult> => {
    let opened = await switchToProjectById(coreProjectId(sourcePath), { emitSwitchedEvent: false, discardUnsaved });
    const inCloud = !opened.success && opened.errorCode === 'PROJECT_CLOUD_SYNCED';
    if (inCloud && copyToLocal) opened = await (await import('../services/cloud-project')).copyProjectHereAndOpen(sourcePath, { emitSwitchedEvent: false, discardUnsaved });
    if (isUnsavedRefusal(opened.errorCode)) return unsavedRefusal('project_open', opened.error);
    if (inCloud && !copyToLocal) {
      const { localCopies } = await (await import('../services/cloud-project')).cloudProjectFacts(sourcePath);
      const reason = `${localCopies.length > 0 ? `A copy is on this computer already: open ${localCopies[0].path} to go on with it. ` : ''}Pass copyToLocal: true to copy the project into the folder for new projects and open the copy; the project in the cloud folder is not changed.`;
      return {
        success: false,
        action: 'project_open',
        message: `Open failed: ${opened.error ?? 'the project is in a cloud-synced folder'} ${reason}`,
        error: 'project_cloud_synced',
        remediation: mkRemediation('unsupported_value', { reason, retryable: false }),
        changes: { warnings: [], localCopies },
      };
    }
    if (!opened.success) {
      return {
        success: false,
        action: 'project_open',
        message: `Open failed: ${opened.error ?? 'unknown'}`,
        error: opened.error ?? 'open_failed',
        remediation: mkRemediation('unknown', { retryable: opened.mayWorkLater === true }),
        changes: { warnings: [] },
      };
    }
    const projectId = opened.projectId ?? coreProjectId(sourcePath);
    const now = getCurrentCoreProject();
    // What the musician is told on the page about this open is told here too.
    // A project that opened read-only says so first, unless one of the notices is the reason.
    const told = openNoticeBanners(now?.notices ?? []).filter(({ severity }) => severity !== 'info');
    const readOnly = now && !told.some(({ sticky }) => sticky) ? modeBanner(now.mode, now.readOnlyWhy) : null;
    const warnings = [...(readOnly ? [readOnly] : []), ...told].map(({ message }) => message);
    return {
      success: true,
      action: 'project_open',
      message: [`Project '${now?.name ?? sourcePath}' opened.${droppedWords(opened.dropped)}`, ...warnings].join(' '),
      changes: { projectId, projectName: now?.name ?? null, kind: 'core', outcome: inCloud ? 'copied' : 'switched', ...(inCloud ? { path: opened.projectPath } : {}), warnings, ...droppedFields(opened.dropped) },
      events: [makeDomainEvent('project:switched', { projectId })],
    };
  });
  if (isProjectTransitionBusyResult(outcome)) return projectTransitionBusyFailure('project_open', outcome);
  return outcome;
}

/** A song file from Studio on the Web: always a new project, never the open one. */
async function importWebSong(sourcePath: string, discardUnsaved: boolean): Promise<OperationResult> {
  const { openWebSong } = await import('../services/web-song-open');
  const { runExclusiveProjectTransition, isProjectTransitionBusyResult } = await import('../services/project-transition-guard');
  const outcome = await runExclusiveProjectTransition('new', sourcePath, async (): Promise<OperationResult> => {
    const opened = await openWebSong(sourcePath, { discardUnsaved });
    if (!opened.success) {
      if (isUnsavedRefusal(opened.errorCode)) return unsavedRefusal('project_open', opened.error);
      return {
        success: false,
        action: 'project_open',
        message: `Open failed: ${opened.error}`,
        error: opened.errorCode === 'WEB_SONG_FILE' ? 'web_song_file' : opened.errorCode,
        remediation: mkRemediation('unsupported_value', { reason: opened.error, retryable: false }),
        changes: { warnings: [] },
      };
    }
    const { projectId, projectName, projectPath, warnings } = opened;
    return {
      success: true,
      action: 'project_open',
      message: [`Opened the Web song as a new project, '${projectName}'.${droppedWords(opened.dropped)}`, ...warnings].join(' '),
      changes: { projectId, projectName, path: projectPath, kind: 'core', outcome: 'imported', warnings, ...droppedFields(opened.dropped) },
      events: [makeDomainEvent('project:created', { projectId, name: projectName })],
    };
  });
  if (isProjectTransitionBusyResult(outcome)) return projectTransitionBusyFailure('project_open', outcome);
  return outcome;
}

/** A project exported as one file: unpacked as a new project, never over one that is there. */
async function openProjectFile(sourcePath: string, discardUnsaved: boolean): Promise<OperationResult> {
  const { openProjectArchive } = await import('../services/project-archive');
  const { runExclusiveProjectTransition, isProjectTransitionBusyResult } = await import('../services/project-transition-guard');
  const outcome = await runExclusiveProjectTransition('open-file', sourcePath, async (): Promise<OperationResult> => {
    const opened = await openProjectArchive(sourcePath, { discardUnsaved, emitSwitchedEvent: false });
    if (!opened.success || !opened.projectId) {
      if (isUnsavedRefusal(opened.errorCode)) return unsavedRefusal('project_open', opened.error);
      const error = opened.errorCode === 'PROJECT_FILE' ? 'project_file' : opened.errorCode === 'PROJECT_NOT_FOUND' ? 'file_not_found' : opened.errorCode ?? 'open_failed';
      return {
        success: false,
        action: 'project_open',
        message: `Open failed: ${opened.error ?? 'unknown'}`,
        error,
        remediation: mkRemediation('unsupported_value', { reason: opened.error, retryable: false }),
        changes: { warnings: opened.warnings },
      };
    }
    const { projectId, projectName, projectPath, warnings } = opened;
    return {
      success: true,
      action: 'project_open',
      message: [`Opened the project file as a new project, '${projectName ?? projectPath}'.${droppedWords(opened.dropped)}`, ...warnings].join(' '),
      changes: { projectId, projectName, path: projectPath, kind: 'core', outcome: 'imported', warnings, ...droppedFields(opened.dropped) },
      events: [makeDomainEvent('project:switched', { projectId })],
    };
  });
  if (isProjectTransitionBusyResult(outcome)) return projectTransitionBusyFailure('project_open', outcome);
  return outcome;
}

export const project_open: ToolDefinition = {
  name: 'project_open',
  scope: 'project',
  deferLoading: true,
  emits: ['project:created', 'project:switched'],
  cli: {
    command: 'project open',
    examples: ['sas run project_open -p path="~/Music/Signals and Sorcery/New engine/MySet.sasproject"'],
  },
  description: `Open a project by path: a .sasproject package (the project format of the engine this app runs). It opens on the engine (outcome 'switched', kind 'core'), loaded and bound.

A .sas document or a .sasproj file uses the retired engine format: it is refused (error LEGACY_REFUSED) before the file is read, and nothing is changed. This app ships no converter.

A .sasplay song file saved by Web Lab opens as a NEW project (outcome 'imported'; the file is not changed); warnings names what did not come across, such as the tracks that need a sound.

A .zip file made by project_export (Song.sasproject.zip) is unpacked into the folder for new projects and opens as a NEW project (outcome 'imported'; the file is not changed and no project is replaced).

A project in a cloud-synced folder (iCloud Drive, Dropbox, OneDrive) is not opened in place: project_cloud_synced, with the copies of it that are on this computer already (localCopies). With copyToLocal it is copied into the folder for new projects, checked, and the copy opens (outcome 'copied', path); the project in the cloud folder is only read.

INPUTS: path (string, required; supports ~); copyToLocal (boolean, optional); discardUnsaved (optional).
OUTPUTS: success → { changes: { projectId, projectName, outcome: 'switched' | 'imported' | 'copied', warnings, kind: 'core' } }. Failure → project_cloud_synced, LEGACY_REFUSED (a .sas/.sasproj), web_song_file (a .sasplay that cannot be read), project_file (a .zip that is no whole project), not_a_project (any other path), file_not_found.`,
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Path to a .sasproject package, a .sasproject.zip project file or a .sasplay song file (supports ~); a .sas / .sasproj is refused' },
      copyToLocal: { type: 'boolean', description: 'A project in a cloud-synced folder: copy it to this computer and open the copy (default false: refused). Any other project opens where it is' },
      discardUnsaved: DISCARD_UNSAVED,
    },
    required: ['path'],
  },
  async handler(params): Promise<OperationResult> {
    const rawPath = typeof params.path === 'string' ? params.path.trim() : '';
    if (rawPath.length === 0) {
      return {
        success: false,
        action: 'project_open',
        message: "project_open requires a non-empty 'path'",
        error: 'missing_path',
        remediation: mkRemediation('fs_path_invalid', { retryable: false }),
      };
    }
    try {
      const os = await import('os');
      const fs = await import('fs');
      const { isSasprojectPath, isLegacyProjectPath, isProjectArchivePath, isWebSongPath } = await import('../../shared/types/project-ref');
      const { pickedProjectPath } = await import('../services/picked-project');
      const sourcePath = await pickedProjectPath(rawPath.startsWith('~')
        ? path.join(os.homedir(), rawPath.slice(1))
        : rawPath);
      // D-672: the Rust-only app opens only a .sasproject package. A legacy project (.sas / .sasproj) is refused
      // before anything reads it (the file stays byte-identical); no converter ships.
      if (!isSasprojectPath(sourcePath)) {
        if (isLegacyProjectPath(sourcePath)) {
          const { REFUSE_LEGACY_IN_CORE_ONLY, LEGACY_PROJECT_REFUSED_CODE } = await import('../services/core-project-session');
          return {
            success: false,
            action: 'project_open',
            message: REFUSE_LEGACY_IN_CORE_ONLY,
            error: LEGACY_PROJECT_REFUSED_CODE,
            remediation: mkRemediation('unsupported_value', { reason: REFUSE_LEGACY_IN_CORE_ONLY, retryable: false }),
          };
        }
        if (isWebSongPath(sourcePath)) {
          return importWebSong(path.resolve(sourcePath), params.discardUnsaved === true);
        }
        if (isProjectArchivePath(sourcePath)) {
          return openProjectFile(path.resolve(sourcePath), params.discardUnsaved === true);
        }
        return {
          success: false,
          action: 'project_open',
          message: `Not a project: pick a .sasproject package (${path.basename(sourcePath)})`,
          error: 'not_a_project',
          remediation: mkRemediation('fs_path_invalid', { retryable: false }),
        };
      }
      if (!fs.existsSync(sourcePath)) {
        return {
          success: false,
          action: 'project_open',
          message: `No file at ${sourcePath}`,
          error: 'file_not_found',
          remediation: mkRemediation('fs_path_invalid', { retryable: false }),
        };
      }
      return openCorePackage(path.resolve(sourcePath), params.discardUnsaved === true, params.copyToLocal === true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        action: 'project_open',
        message: `Open failed: ${msg}`,
        error: msg,
        remediation: mkRemediation('unknown', { retryable: false }),
      };
    }
  },
};


/**
 * S-704 (D-499 headless, plan S-699 §13.4): close the open core project, the step a project switch or the quit runs
 * (`closeCoreProject`: the core commits, then releases the package). No project open: nothing to do. A legacy project
 * has no close (unchanged: this is not a legacy change).
 */
export const project_close: ToolDefinition = {
  name: 'project_close',
  scope: 'project',
  deferLoading: true,
  emits: ['project:closed'],
  cli: {
    command: 'project close',
    examples: ['sas run project_close'],
  },
  description: `Close the open new-engine (.sasproject) project: the engine commits it to its package, then releases it; the app is left with no project open. Reopen it with project_open {path}.

WHEN NOT TO USE: a legacy (.sas) project has no close (switch to another project instead).
INPUTS: discardUnsaved (optional).
OUTPUTS: success → { changes: { closed: true|false, unsaved, message?, dropped? } } (closed: false when no project was open; unsaved: true when the close's commit did not land, with the words why).`,
  inputSchema: { type: 'object', properties: { discardUnsaved: DISCARD_UNSAVED } },
  async handler(params): Promise<OperationResult> {
    try {
      const { getCurrentCoreProject } = await import('../services/core-project-state');
      const core = getCurrentCoreProject();
      if (!core) {
        const { projectBindingService } = await import('../../music-engine/services/project-binding-service');
        if (projectBindingService.getCurrentProject()) {
          const remediation = mkRemediation('unsupported_value', {
            reason: 'A legacy project has no close: switch to another project instead (project_switch).',
            retryable: false,
          });
          return { success: false, action: 'project_close', message: remediation.reason, error: 'unsupported_in_legacy_project', remediation };
        }
        return { success: true, action: 'project_close', message: 'No project is open', changes: { closed: false, unsaved: false } };
      }
      const projectId = core.id;
      const { closeCoreProject } = await import('../services/core-project-session');
      const { runExclusiveProjectTransition, isProjectTransitionBusyResult } = await import('../services/project-transition-guard');
      const outcome = await runExclusiveProjectTransition('close', core.path, async (): Promise<OperationResult> => {
        const r = await closeCoreProject({ expected: core, discardUnsaved: params?.discardUnsaved === true });
        if (isUnsavedRefusal(r.errorCode)) return unsavedRefusal('project_close', r.error);
        if (!r.success) {
          return {
            success: false,
            action: 'project_close',
            message: `Close failed: ${r.error ?? 'unknown'}`,
            error: r.errorCode ?? r.error ?? 'close_failed',
            remediation: mkRemediation('unknown', { retryable: !r.errorCode, reason: r.error }),
          };
        }
        const unsaved = r.saved === false;
        return {
          success: true,
          action: 'project_close',
          message: unsaved ? (r.message ?? `Closed '${core.name}' without saving`) : `Closed '${core.name}'`,
          // #233 item 10 (D-499): the close's save warnings, unchanged (present only when the core sent any).
          changes: { closed: true, unsaved, ...(r.message ? { message: r.message } : {}), ...(r.warnings ? { warnings: r.warnings } : {}), ...droppedFields(r.dropped) },
          events: [makeDomainEvent('project:closed', { projectId, unsaved })],
        };
      });
      if (isProjectTransitionBusyResult(outcome)) return projectTransitionBusyFailure('project_close', outcome);
      return outcome;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, action: 'project_close', message: `Close failed: ${msg}`, error: msg, remediation: mkRemediation('unknown', { retryable: true }) };
    }
  },
};

export const projectDocumentTools: ToolDefinition[] = [
  project_save,
  project_save_as,
  project_delete,
  project_switch,
  project_open,
  project_close,
];
