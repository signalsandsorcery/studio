/**
 * Ableton-export tools (Phase 4.4) — agent twins of the `ableton:export*`
 * IPC handlers, sharing the service-level glue (`abletonBundlePath` +
 * `runLockedAbletonExport`) so both surfaces run the identical flow.
 *
 * Exports run minutes (per-track offline renders under the render lock), so
 * both tools follow the async-job contract: the call returns a jobId
 * immediately; progress/result flow through get_job_status / wait_for_job.
 * The `ableton:export-completed` domain event is emitted onto the bus at
 * job completion (the jobId response itself carries no events — the
 * registry's event-contract check skips async jobId responses).
 *
 * `irreversible: true` — the bundle is written OUTSIDE the app sandbox
 * (Ableton's extension handoff dir) and may overwrite a prior export of the
 * same name, so agent calls go through the approval gate.
 */

import type {
  ToolDefinition,
  OperationResult,
} from '../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { startAsyncJob, type WorkflowOutcome } from '../services/async-job-helper';
import { requireProjectAsync, findSceneBySelector } from './lib/prerequisites';

async function emitExportCompleted(scope: 'scene' | 'project', bundlePath: string): Promise<void> {
  try {
    const { DomainEventBus } = await import('../services/domain-event-bus');
    DomainEventBus.getInstance().emitAll([
      makeDomainEvent('ableton:export-completed', { scope, bundlePath }),
    ]);
  } catch {
    // Event relay is best-effort; the job result still carries the path.
  }
}

export const ableton_export_scene: ToolDefinition = {
  name: 'ableton_export_scene',
  scope: 'project',
  deferLoading: true,
  irreversible: true,
  emits: ['ableton:export-completed'],
  cli: {
    command: 'ableton export-scene',
    examples: ['sas ableton export-scene "Chorus"'],
  },
  description: `Export ONE scene as an Ableton Live handoff bundle (WAV + per-track MIDI + scene.json) into the sas-ableton-extension's sandbox folder, where Live materializes it as a Session-view scene.

ASYNC: returns a jobId immediately (renders run under the engine render lock and can take minutes). Poll get_job_status or block on wait_for_job.
INPUTS: scene (string selector, required).
OUTPUTS (terminal job payload): { outputDir, sceneCount, trackCount, warnings }.`,
  inputSchema: {
    type: 'object',
    properties: {
      scene: { type: 'string', description: 'Scene to export (name, id, or natural reference)' },
    },
    required: ['scene'],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('ableton_export_scene');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const sceneCheck = await findSceneBySelector(String(params.scene ?? ''), 'ableton_export_scene');
    if (!sceneCheck.ok) return sceneCheck.errorResult;

    const projectId = projectCheck.project.id;
    const projectName = projectCheck.project.name ?? 'Project';

    return startAsyncJob(
      {
        toolName: 'ableton_export_scene',
        metadata: { projectId, sceneId: sceneCheck.sceneId, sceneName: sceneCheck.sceneName },
        etaSeconds: { min: 10, max: 300 },
        blockingDownstream: [],
        resultLabel: 'Ableton scene bundle',
      },
      async (reportProgress): Promise<WorkflowOutcome<Record<string, unknown>>> => {
        reportProgress(5, 'Preparing bundle folder…');
        const {
          abletonBundlePath,
          runLockedAbletonExport,
          exportSceneToAbletonBundle,
        } = await import('../services/ableton-export-service');
        const bundleDir = await abletonBundlePath(`${projectName} - ${sceneCheck.sceneName}`);
        const result = await runLockedAbletonExport((deps) =>
          exportSceneToAbletonBundle(deps, {
            projectId,
            sceneId: sceneCheck.sceneId,
            outputDir: bundleDir,
          }),
        );
        if (!result.success) {
          return { ok: false, error: result.error ?? 'Ableton export failed' };
        }
        await emitExportCompleted('scene', result.outputDir ?? bundleDir);
        return {
          ok: true,
          data: {
            outputDir: result.outputDir,
            sceneCount: result.sceneCount,
            trackCount: result.trackCount,
            warnings: result.warnings,
          },
        };
      },
    );
  },
};

export const ableton_export_project: ToolDefinition = {
  name: 'ableton_export_project',
  scope: 'project',
  deferLoading: true,
  irreversible: true,
  emits: ['ableton:export-completed'],
  cli: {
    command: 'ableton export-project',
    examples: ['sas ableton export-project'],
  },
  description: `Export ALL scenes of the bound project as an Ableton Live handoff bundle (one Session-view row per scene).

ASYNC: returns a jobId immediately; whole-project exports can run several minutes. Poll get_job_status or block on wait_for_job.
INPUTS: none (operates on the bound project).
OUTPUTS (terminal job payload): { outputDir, sceneCount, trackCount, warnings }.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('ableton_export_project');
    if (!projectCheck.ok) return projectCheck.errorResult;

    const projectId = projectCheck.project.id;
    const projectName = projectCheck.project.name ?? 'Project';

    return startAsyncJob(
      {
        toolName: 'ableton_export_project',
        metadata: { projectId, projectName },
        etaSeconds: { min: 30, max: 900 },
        blockingDownstream: [],
        resultLabel: 'Ableton project bundle',
      },
      async (reportProgress): Promise<WorkflowOutcome<Record<string, unknown>>> => {
        reportProgress(5, 'Preparing bundle folder…');
        const {
          abletonBundlePath,
          runLockedAbletonExport,
          exportProjectToAbletonBundle,
        } = await import('../services/ableton-export-service');
        const bundleDir = await abletonBundlePath(projectName);
        const result = await runLockedAbletonExport((deps) =>
          exportProjectToAbletonBundle(deps, { projectId, outputDir: bundleDir }),
        );
        if (!result.success) {
          return { ok: false, error: result.error ?? 'Ableton export failed' };
        }
        await emitExportCompleted('project', result.outputDir ?? bundleDir);
        return {
          ok: true,
          data: {
            outputDir: result.outputDir,
            sceneCount: result.sceneCount,
            trackCount: result.trackCount,
            warnings: result.warnings,
          },
        };
      },
    );
  },
};

export const ableton_clear_exports: ToolDefinition = {
  name: 'ableton_clear_exports',
  scope: 'project',
  deferLoading: true,
  irreversible: true,
  emits: ['ableton:exports-cleared'],
  cli: {
    command: 'ableton clear-exports',
    examples: ['sas run ableton_clear_exports'],
  },
  description: `Delete ALL staged Ableton export bundles from the handoff folder (the per-scene/project folders ableton_export_scene/_project wrote). IRREVERSIBLE — bundles are removed from disk; re-create them by re-running an export. Bundles Live has already imported into a Set are unaffected (Live copies media on import). The handoff root folder itself is kept.

WHEN TO USE: User asks to clean up / reclaim disk from old Ableton exports ("clear my Ableton exports").
WHEN NOT TO USE: To export, use ableton_export_scene / ableton_export_project. This clears the ENTIRE staging folder, not one bundle.
INPUTS: none.
OUTPUTS: success → { changes: { removed, exportRoot } } and an ableton:exports-cleared event. removed = number of bundle folders deleted (0 when the folder was already empty).`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const action = 'ableton_clear_exports';
    try {
      // Same pure deletion logic the 'ableton:clearExports' IPC handler runs
      // (app-paths-core.clearAbletonExports over the real fs) — extraction
      // parity by construction.
      const { clearAbletonExports } = await import('../ipc-handlers/app-paths-core');
      const { ABLETON_EXPORT_ROOT } = await import('../services/ableton-export-service');
      const fs = await import('fs');
      const result = clearAbletonExports(ABLETON_EXPORT_ROOT, fs);
      if (!result.success) {
        return {
          success: false,
          action,
          message: `Failed to clear Ableton exports: ${result.error ?? 'unknown error'}`,
          error: result.error ?? 'clear failed',
          suggestion: 'Check the export folder is not locked by another app (e.g. Live mid-import) and retry.',
        };
      }
      return {
        success: true,
        action,
        message:
          result.removed > 0
            ? `Cleared ${result.removed} staged Ableton export bundle(s)`
            : 'Ableton export folder was already empty',
        changes: { removed: result.removed, exportRoot: ABLETON_EXPORT_ROOT },
        events: [makeDomainEvent('ableton:exports-cleared', { removed: result.removed })],
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to clear Ableton exports',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

export const abletonExportTools: ToolDefinition[] = [
  ableton_export_scene,
  ableton_export_project,
  ableton_clear_exports,
];
