/**
 * Project-level tools (Phase 1d).
 *
 * Wrapper tools around projectBindingService for agent-facing project CRUD.
 * Currently ships:
 *   - list_projects
 *   - create_project
 *
 * Future: switch_project, delete_project (wrapping the equivalent IPC handlers).
 */

import { DISCARD_UNSAVED, droppedFields, droppedWords, isUnsavedRefusal, unsavedJobRefusal } from './leaving-unsaved';
import type { UnsavedInMemory } from '../services/core-project-notices';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { startAsyncJob, type WorkflowOutcome } from '../services/async-job-helper';
import { makeDomainEvent } from '../../shared/types/domain-events';

interface ProjectListing {
  id: string;
  name: string;
  path: string | null;
  lastOpened: string | null;
  active: boolean;
  /** P4a: with the new engine on, which engine made it, whether this app can open it (and why not), and the folder check. */
  kind?: 'legacy' | 'core';
  openable?: boolean;
  refusal?: string;
  fileExists?: boolean;
}

/** P4a (S-871): the merged list (core-project-session listCoreAwareProjects, the UI's own merge). */
async function coreAwareListing(
  raw: ReadonlyArray<{ id: string; name: string; projectPath: string | null; updatedAt: string | null }>,
  activeLegacyId: string | null
): Promise<ProjectListing[]> {
  const fs = await import('fs');
  const { listCoreAwareProjects } = await import('../services/core-project-session');
  const { getCurrentCoreProject } = await import('../services/core-project-state');
  const { canonicalPackagePath } = await import('../library/package-path');
  const cur = getCurrentCoreProject();
  const openCorePath = cur?.path ? canonicalPackagePath(cur.path) : null;
  const merged = listCoreAwareProjects(
    raw.map((p) => ({ id: p.id, name: p.name, boundProjectPath: p.projectPath ?? '', updatedAt: p.updatedAt ?? '', fileExists: p.projectPath ? fs.existsSync(p.projectPath) : false }))
  );
  return merged.map((e) => ({
    id: e.id,
    name: e.name,
    path: e.boundProjectPath || null,
    lastOpened: e.updatedAt || null,
    active: e.kind === 'core' ? cur?.id === e.id || (openCorePath !== null && canonicalPackagePath(e.boundProjectPath) === openCorePath) : activeLegacyId === e.id,
    kind: e.kind,
    openable: e.openable,
    ...(e.refusal ? { refusal: e.refusal } : {}),
    fileExists: e.fileExists,
  }));
}

export const list_projects: ToolDefinition = {
  name: 'list_projects',
  cli: {
    command: 'project list',
    examples: [
      'sas project list',
      'sas --json project list',
    ],
  },
  description: `List every known project (id, name, path, last-opened timestamp): the projects made with the new engine (id "core:<path>", kind "core") and any legacy ones (kind "legacy", openable=false in this app). The open project is flagged active=true.

WHEN TO USE: User asks "what projects do I have?", "show me my projects", "which project am I working on?". Use to confirm what exists before calling create_project (avoids duplicate-name failures).
WHEN NOT TO USE: For the currently-bound project's details only, call project_get_status instead. For scene lists within a project, call scene_get_all.
INPUTS: No parameters.
OUTPUTS: success → { changes: { projects: [{ name, id, path, lastOpened, active }], count } } sorted newest-first. Empty-list case still returns success=true with a suggestion to call create_project. Failure → { error, suggestion } on DB errors.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    try {
      // P4a (S-871, D-499): the retired engine's DB is never opened once retired (P2); its rows are simply absent.
      // S-591C: the legacy rows are always none (the binding store's getAllProjects() read is gone, and the DB layer is
      // deleted, D-879); the list is the new-engine packages, and no legacy project is ever the active one.
      const raw: Array<{ id: string; name: string; projectPath: string | null; updatedAt: string | null }> = [];

      // P4a (S-871, D-499 gap): as the UI's list does (binding:listProjects), the new-engine packages from the library
      // index, merged with the legacy rows newest first.
      const projects: ProjectListing[] = await coreAwareListing(raw, null);

      if (projects.length === 0) {
        return {
          success: true,
          action: 'list_projects',
          message: 'No projects exist yet',
          changes: { projects: [], count: 0 },
          suggestion: 'Call create_project -p name="My Set" to make and bind a new project, then retry.',
        };
      }

      return {
        success: true,
        action: 'list_projects',
        message: `Found ${projects.length} project${projects.length === 1 ? '' : 's'}`,
        changes: { projects, count: projects.length },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        action: 'list_projects',
        message: 'Failed to list projects',
        error: msg,
        suggestion: 'Check the database is reachable and the app completed initialization.',
      };
    }
  },
};

interface CreateProjectChanges {
  projectId: string;
  name: string;
  path: string;
  dropped?: UnsavedInMemory;
}

export const create_project: ToolDefinition = {
  name: 'create_project',
  cli: {
    command: 'project create',
    examples: [
      'sas run create_project -p name="My Set"',
      'sas project create --name "Live Set 1"',
    ],
  },
  description: `Create a new empty project and bind it as the active project. Use this when no project is bound and the user (or a prior tool failure) needs one to proceed.

WHEN TO USE: After a tool returns "No project bound" — call create_project, then retry the original command. Also when the user explicitly asks for a fresh project ("start a new project", "make a new set").
WHEN NOT TO USE: If a project is already bound, do NOT call this — it will replace the active project. Call list_projects first if unsure.
INPUTS: name="My Set" (string, required — the project's display name).
OUTPUTS: success → { changes: { projectId, name, path } } and the project is now active. The active scene is a fresh empty 4-bar scene. Failure → { error } if the Rust engine or package creation is unavailable. No legacy project is created.`,
  inputSchema: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: 'Display name for the new project.',
      },
      dependsOn: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional jobIds this create_project depends on. The job queues until every dependency completes; on any failure the job cascade-fails.',
      },
    },
    required: ['name'],
  },
  async handler(params): Promise<OperationResult> {
    const name = typeof params.name === 'string' ? params.name.trim() : '';

    // (1) Sync gates — fail fast.
    if (!name) {
      return {
        success: false,
        action: 'create_project',
        message: 'create_project requires a non-empty name',
        error: 'missing name',
        suggestion: 'Pass name="My Set" (or any short label).',
      };
    }
    // (2) Queue the async work.
    const depsRaw = params.dependsOn;
    const dependsOn = Array.isArray(depsRaw) && depsRaw.every((d) => typeof d === 'string')
      ? (depsRaw as string[])
      : undefined;

    return startAsyncJob(
      {
        toolName: 'create_project',
        metadata: { name },
        etaSeconds: { min: 1, max: 5 },
        blockingDownstream: ['scene_create', 'compose_scene', 'add_instrument'],
        resultLabel: 'project',
        dependsOn,
      },
      async (reportProgress): Promise<WorkflowOutcome<OperationResult>> => {
        // D653/D660: ordinary creation always uses the core package path, without a window or legacy DB.
        reportProgress(20, `Creating project "${name}"…`);
        const [{ newCoreProject }, { runExclusiveProjectTransition }] = await Promise.all([
          import('../services/core-project-session'),
          import('../services/project-transition-guard'),
        ]);
        const created = await runExclusiveProjectTransition('new', name, () => newCoreProject({ name }, { discardUnsaved: params.discardUnsaved === true }));
        if (!created.success) {
          if ('errorCode' in created && isUnsavedRefusal(created.errorCode)) return unsavedJobRefusal('create_project', created.error);
          return { ok: false, error: `Project creation failed: ${created.error ?? 'unknown'}` };
        }
        const coreChanges: CreateProjectChanges = { projectId: created.projectId ?? '', name, path: created.projectPath ?? '', ...droppedFields(created.dropped) };
        reportProgress(100, `Created project "${name}"`);
        return {
          ok: true,
          data: {
            success: true,
            action: 'create_project',
            message: `Created project "${name}".${droppedWords(created.dropped)}`,
            changes: coreChanges as unknown as Record<string, unknown>,
          },
        };
      },
    );
  },
};

/**
 * S-573 (Steve, D-475: "The end goal is EVERY UI feature should be able to be controlled via an API"): New project as
 * a tool, the path of New Project… (binding:newProject): newCoreProject under the one-transition guard (a core package
 * in the default folder, created and opened by the core, its default scene seeded), then the renderer's reset.
 * D-451 / D-448 hold: it is a separate, clearly named tool; plain New and create_project are unchanged. The button's
 * save prompt is not shown: an agent's project change never opens a dialog (save-prompt-service.ts), and the prompt
 * never asks for a core project. No music-DB row is written (D-452): the project lives in its package.
 */
export const project_create_new_engine: ToolDefinition = {
  name: 'project_create_new_engine',
  deferLoading: true,
  // an async job: the event goes on the bus when the job completes (the registry exempts the job reply)
  emits: ['project:created'],
  cli: {
    command: 'project create-new-engine',
    examples: ['sas run project_create_new_engine -p name="Trial Song"', 'sas project create-new-engine --name "Sketch"'],
  },
  description: `Create a new project and open it. It creates a core package (every New does now): the same as "New Project..." in the project menu or "+ New Project" in the project list (binding:newProject); create_project makes the same project.

WHEN TO USE: The user asks for a new project made and opened in the default "New engine" folder ("make a new project called Sketch"). create_project makes the same kind of project.
WHEN NOT TO USE: When a project should stay open: this replaces the open project (its edits are kept; nothing is deleted).
INPUTS: name (optional, default "Untitled"): the project name; the package goes in the default "New engine" folder (a number is added when the name is taken).
OUTPUTS: an async job (wait_for_job): success → { changes: { projectId, name, path, kind: "core" } } and the project is open with one empty scene ("Scene 1"). Failure → the reason (a cloud-synced folder, the engine did not start).`,
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Display name for the new project (default "Untitled").' },
      discardUnsaved: DISCARD_UNSAVED,
      dependsOn: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional jobIds this call depends on. The job queues until every dependency completes; on any failure the job cascade-fails.',
      },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'project_create_new_engine';
    const name = typeof params.name === 'string' && params.name.trim() !== '' ? params.name.trim() : 'Untitled';
    const depsRaw = params.dependsOn;
    const dependsOn = Array.isArray(depsRaw) && depsRaw.every((d) => typeof d === 'string') ? (depsRaw as string[]) : undefined;
    return startAsyncJob(
      {
        toolName: action,
        metadata: { name },
        etaSeconds: { min: 5, max: 150 },
        blockingDownstream: ['scene_create', 'panel_create_track', 'scene_generate_contract'],
        resultLabel: 'project',
        dependsOn,
      },
      async (reportProgress): Promise<WorkflowOutcome<OperationResult>> => {
        reportProgress(10, `Creating the new-engine project "${name}"…`);
        const [{ newCoreProject }, { runExclusiveProjectTransition, isProjectTransitionBusyResult }] = await Promise.all([
          import('../services/core-project-session'),
          import('../services/project-transition-guard'),
        ]);
        const created = await runExclusiveProjectTransition('new', name, () => newCoreProject({ name }, { discardUnsaved: params.discardUnsaved === true }));
        if (isProjectTransitionBusyResult(created)) return { ok: false, error: `Project creation failed: ${created.error}` };
        if (!created.success && isUnsavedRefusal(created.errorCode)) return unsavedJobRefusal(action, created.error);
        if (!created.success) return { ok: false, error: `Project creation failed: ${created.error ?? created.errorCode ?? 'unknown'}` };
        // The button's renderer reset and its project:created (binding:newProject's core branch).
        try {
          const { BrowserWindow } = await import('electron');
          for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('project:reset');
        } catch {
          // no window (tests, headless): nothing to reset
        }
        const projectName = created.projectName ?? name;
        // A job's result is not relayed to the event bus: the event goes out here, as the IPC sends it.
        const { DomainEventBus } = await import('../services/domain-event-bus');
        DomainEventBus.getInstance().emit(makeDomainEvent('project:created', { projectId: created.projectId ?? '', name: projectName }));
        reportProgress(100, `Created the new-engine project "${projectName}"`);
        return {
          ok: true,
          data: {
            success: true,
            action,
            message: `Created and opened the new-engine project "${projectName}".${droppedWords(created.dropped)}`,
            changes: { projectId: created.projectId ?? '', name: projectName, path: created.projectPath ?? '', kind: 'core', ...droppedFields(created.dropped) },
          },
        };
      }
    );
  },
};

export const projectTools: ToolDefinition[] = [list_projects, create_project, project_create_new_engine];
