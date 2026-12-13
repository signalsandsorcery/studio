/**
 * Render-cache tools (Phase 5a) — agent visibility + control over the
 * content-addressed render cache, wrapping the SAME `render-service` calls
 * the `render:*` IPC handlers use.
 *
 * Three tools cover the whole read/mark/prune surface:
 *   - render_get_status   — per-source row, or project-wide stats
 *   - render_mark_stale   — invalidate (optionally delete) a source's render
 *   - render_cleanup_stale — prune every stale render (approval-gated: files
 *     are deleted from disk and re-rendering large projects is expensive)
 *
 * Plus the per-scene mastering surface (parity plan Phase 1), wrapping the
 * SAME service calls as the `scene:getRenderConfig` / `scene:setRenderConfig`
 * / `scene:reRenderWithConfig` IPC handlers:
 *   - scene_get_render_config — read a scene's staged/applied mastering config
 *   - scene_set_render_config — stage a new mastering config (validated)
 *   - render_ensure           — re-render the scene through the staged config
 *     (async job; holds the global render lock)
 */

import type {
  ToolDefinition,
  OperationResult,
} from '../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import {
  validateSceneRenderConfig,
  type SceneRenderConfig,
} from '../../shared/types/scene-render-config.types';
import { projectBindingService } from '../../music-engine/services/project-binding-service';
import { mkRemediation } from '../services/next-steps-engine';
import { startAsyncJob } from '../services/async-job-helper';
import {
  requireProjectAsync,
  requireActiveSceneAsync,
  findSceneBySelector,
} from './lib/prerequisites';

type RenderSourceType = 'scene' | 'transition';

function normalizeSourceType(raw: unknown): RenderSourceType | null {
  return raw === 'scene' || raw === 'transition' ? raw : null;
}

export const render_get_status: ToolDefinition = {
  name: 'render_get_status',
  scope: 'project',
  deferLoading: true,
  cli: {
    command: 'render status',
    examples: [
      'sas render status',
      'sas run render_get_status -p sourceId=<sceneId> -p sourceType=scene',
    ],
  },
  description: `Read the render cache: pass sourceId+sourceType for one source's cached render (path, staleness, bpm/bars), or omit them for project-wide stats (total/stale counts and sizes).

WHEN TO USE: "is the chorus rendered?", "how big is the render cache?", before deck queueing to predict whether a render will be needed.
OUTPUTS: per-source → { changes: { render: { filePath, isStale, bpm, bars } | null } }; stats → { changes: { stats } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      sourceId: { type: 'string', description: 'Scene or transition DB id' },
      sourceType: { type: 'string', enum: ['scene', 'transition'] },
    },
    required: [],
  },
  async handler(): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('render_get_status');
    if (!projectCheck.ok) return projectCheck.errorResult;
    try {
      // The renders table was the retired music DB's (D-672): thrown inside the try, so the caught envelope is unchanged.
      // render_get_status is core-routed on a core project.
      throw new LegacyDatabaseRetiredError('render_get_status: the renders table');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        action: 'render_get_status',
        message: `Failed to read render cache: ${msg}`,
        error: msg,
        remediation: mkRemediation('unknown', { retryable: true }),
      };
    }
  },
};

export const render_mark_stale: ToolDefinition = {
  name: 'render_mark_stale',
  scope: 'project',
  deferLoading: true,
  emits: ['render:cache-stale'],
  cli: {
    command: 'render mark-stale',
    examples: ['sas run render_mark_stale -p sourceId=<sceneId> -p sourceType=scene'],
  },
  description: `Invalidate a source's cached render so the next playback/queue re-renders it. Pass deleteFile=true to also remove the WAV immediately (force re-render).

WHEN TO USE: After out-of-band changes the cache hash can't see, or when the user says a scene "sounds stale/wrong" after edits.
INPUTS: sourceId (required), sourceType ('scene'|'transition', required), deleteFile (optional bool).
OUTPUTS: success → { changes: { markedCount, deleted } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      sourceId: { type: 'string', description: 'Scene or transition DB id' },
      sourceType: { type: 'string', enum: ['scene', 'transition'] },
      deleteFile: { type: 'boolean', description: 'Also delete the cached WAV now' },
    },
    required: ['sourceId', 'sourceType'],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('render_mark_stale');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const sourceId = typeof params.sourceId === 'string' ? params.sourceId : '';
    const sourceType = normalizeSourceType(params.sourceType);
    if (!sourceId || !sourceType) {
      return {
        success: false,
        action: 'render_mark_stale',
        message: "render_mark_stale requires 'sourceId' and sourceType 'scene'|'transition'",
        error: 'invalid_params',
        remediation: mkRemediation('validation_failed', { retryable: false }),
      };
    }
    try {
      // The renders table was the retired music DB's (D-672): thrown inside the try, so the caught envelope is unchanged.
      // render_mark_stale is core-routed on a core project.
      throw new LegacyDatabaseRetiredError('render_mark_stale: the renders table');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        action: 'render_mark_stale',
        message: `Failed to mark stale: ${msg}`,
        error: msg,
        remediation: mkRemediation('unknown', { retryable: true }),
      };
    }
  },
};

export const render_cleanup_stale: ToolDefinition = {
  name: 'render_cleanup_stale',
  scope: 'project',
  deferLoading: true,
  irreversible: true,
  emits: ['render:cache-pruned'],
  cli: {
    command: 'render cleanup',
    examples: ['sas render cleanup'],
  },
  description: `Delete EVERY stale render in the project (WAV files removed from disk). Frees space; fresh renders are kept. Requires user approval — files are deleted and re-rendering a large project is expensive.

OUTPUTS: success → { changes: { deletedCount } }.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('render_cleanup_stale');
    if (!projectCheck.ok) return projectCheck.errorResult;
    try {
      // The renders table was the retired music DB's (D-672): thrown inside the try, so the caught envelope is unchanged.
      // render_cleanup_stale is core-routed on a core project.
      throw new LegacyDatabaseRetiredError('render_cleanup_stale: the renders table');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        action: 'render_cleanup_stale',
        message: `Cleanup failed: ${msg}`,
        error: msg,
        remediation: mkRemediation('unknown', { retryable: true }),
      };
    }
  },
};

// -----------------------------------------------------------------------------
// Per-scene mastering config + re-render (parity plan Phase 1)
// -----------------------------------------------------------------------------

/** Non-empty string guard for the optional sceneId selector param. */
function hasSceneSelector(raw: unknown): raw is string {
  return typeof raw === 'string' && raw.trim().length > 0;
}

/**
 * Map a successful `findSceneBySelector` gate to the DB scene UUID
 * (loop_sections.id — the key `scene_render_configs` and the mastering
 * re-render use). The prereq-helper calls themselves stay DIRECT in each
 * handler so the AST walker (`scripts/generate-prereq-graph.ts`) attributes
 * them to the right tool; only this id-mapping tail is shared.
 */
async function mapSceneCheckToDbId(
  sceneCheck: { sceneId: string; sceneName: string; displayName?: string; dbSceneId?: string },
  action: string,
  projectId: string,
): Promise<
  | { ok: true; dbSceneId: string; sceneLabel: string }
  | { ok: false; errorResult: OperationResult }
> {
  const sceneLabel = sceneCheck.displayName ?? sceneCheck.sceneName;
  const { dbSceneIdFromAnyId } = await import('../services/scene-service');
  const dbSceneId = sceneCheck.dbSceneId ?? dbSceneIdFromAnyId(sceneCheck.sceneId, projectId);
  if (!dbSceneId) {
    return {
      ok: false,
      errorResult: {
        success: false,
        action,
        message: `Scene '${sceneLabel}' is not linked to a database row`,
        error: 'Could not resolve engine sceneId to DB UUID via engine_item_id mapping',
        suggestion:
          'This scene may pre-date the engine_item_id link. Try recreating it via scene_create.',
      },
    };
  }
  return { ok: true, dbSceneId, sceneLabel };
}

export const scene_get_render_config: ToolDefinition = {
  name: 'scene_get_render_config',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  scope: 'scene',
  deferLoading: true,
  cli: {
    command: 'render get-config',
    examples: [
      'sas run scene_get_render_config',
      'sas run scene_get_render_config -p sceneId=Chorus',
    ],
  },
  description: `Read a scene's mastering render config (master gain + brick limiter) — the same per-scene settings the render-card dropdown drives in the UI. Returns both the STAGED config (what the next render will use) and the APPLIED config (what the current cached render was made with), plus an isDefault flag when the scene has never been configured.

WHEN TO USE: "how loud is the chorus mastered?", before scene_set_render_config to show the user current values, or to check whether a staged change is still waiting for a render (configVersion > appliedVersion).
INPUTS: sceneId (optional selector — name, engine id, or DB UUID; defaults to the active scene).
OUTPUTS: success → { changes: { sceneId, config, configVersion, appliedConfig, appliedVersion, isDefault } }. isDefault=true means no row exists yet and the defaults are shown.`,
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: {
        type: 'string',
        description:
          'Scene selector — name, engine sceneId, or DB UUID. Optional; defaults to the active scene.',
      },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('scene_get_render_config');
    if (!projectCheck.ok) return projectCheck.errorResult;

    // Selector provided → resolve it; omitted → the active scene (whose id
    // IS the DB UUID). Direct helper calls keep the AST prereq graph honest.
    let sceneGate: { ok: true; dbSceneId: string; sceneLabel: string };
    if (hasSceneSelector(params.sceneId)) {
      const sceneCheck = await findSceneBySelector(params.sceneId, 'scene_get_render_config');
      if (!sceneCheck.ok) return sceneCheck.errorResult;
      const mapped = await mapSceneCheckToDbId(
        sceneCheck,
        'scene_get_render_config',
        projectCheck.project.id,
      );
      if (!mapped.ok) return mapped.errorResult;
      sceneGate = mapped;
    } else {
      const gate = await requireActiveSceneAsync('scene_get_render_config');
      if (!gate.ok) return gate.errorResult;
      sceneGate = { ok: true, dbSceneId: gate.sceneId, sceneLabel: gate.sceneId };
    }

    try {
      const { getSceneRenderConfig } = await import('../services/scene-render-config-service');
      const snapshot = getSceneRenderConfig(projectCheck.project.id, sceneGate.dbSceneId);
      const isDefault = snapshot.configVersion === 0;
      return {
        success: true,
        action: 'scene_get_render_config',
        message: isDefault
          ? `Scene '${sceneGate.sceneLabel}' uses the default render config (never configured)`
          : `Render config for '${sceneGate.sceneLabel}': gain ${snapshot.config.master_gain_db} dB, limiter ${snapshot.config.limiter.enabled ? 'on' : 'off'} (staged v${snapshot.configVersion}, applied v${snapshot.appliedVersion})`,
        changes: {
          sceneId: sceneGate.dbSceneId,
          config: snapshot.config,
          configVersion: snapshot.configVersion,
          appliedConfig: snapshot.appliedConfig,
          appliedVersion: snapshot.appliedVersion,
          isDefault,
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        action: 'scene_get_render_config',
        message: `Failed to read render config: ${msg}`,
        error: msg,
        remediation: mkRemediation('unknown', { retryable: true }),
      };
    }
  },
};

export const scene_set_render_config: ToolDefinition = {
  name: 'scene_set_render_config',
  scope: 'scene',
  deferLoading: true,
  emits: ['render:cache-stale'],
  cli: {
    command: 'render set-config',
    examples: [
      `sas run scene_set_render_config --json '{"config":{"version":1,"master_gain_db":-3,"limiter":{"enabled":true,"ceiling_dbfs":-0.3,"soft_knee":0.9}}}'`,
      `sas run scene_set_render_config --json '{"sceneId":"Chorus","config":{"version":1,"master_gain_db":2,"limiter":{"enabled":true,"ceiling_dbfs":-0.3,"soft_knee":0.9}}}'`,
    ],
  },
  description: `Stage a new mastering render config (master gain + brick limiter) for a scene. Validated, then persisted as the STAGED config — the cached render does NOT change until render_ensure runs. Read the current shape with scene_get_render_config first and modify it.

WHEN TO USE: "make the chorus louder in the render", "disable the limiter on this scene", "set master gain to -3 dB". Follow up with render_ensure to actually re-render with the new settings.
INPUTS: config (required — full SceneRenderConfig object: { version: 1, master_gain_db (-60..6), limiter: { enabled, ceiling_dbfs (-24..0), soft_knee (0..1] } }), sceneId (optional selector — defaults to the active scene).
OUTPUTS: success → { changes: { sceneId, config, configVersion } } with nextSteps → render_ensure, and emits render:cache-stale (the applied render no longer matches the staged config). Validation failure → { success: false, error: <validator message> }.`,
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: {
        type: 'string',
        description:
          'Scene selector — name, engine sceneId, or DB UUID. Optional; defaults to the active scene.',
      },
      config: {
        type: 'object',
        description:
          'Full SceneRenderConfig: { version: 1, master_gain_db: number, limiter: { enabled: boolean, ceiling_dbfs: number, soft_knee: number } }.',
      },
    },
    required: ['config'],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('scene_set_render_config');
    if (!projectCheck.ok) return projectCheck.errorResult;

    // Validate FIRST (mirrors the scene:setRenderConfig IPC handler) so a
    // malformed config never touches the DB.
    let validated: SceneRenderConfig;
    try {
      validated = validateSceneRenderConfig(params.config);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        action: 'scene_set_render_config',
        message: `Invalid render config: ${msg}`,
        error: msg,
        suggestion:
          'Call scene_get_render_config to see the current (valid) shape, modify the fields you need, and pass the FULL object back.',
        remediation: mkRemediation('validation_failed', { retryable: false }),
      };
    }

    // Selector provided → resolve it; omitted → the active scene. Direct
    // helper calls keep the AST prereq graph honest.
    let sceneGate: { ok: true; dbSceneId: string; sceneLabel: string };
    if (hasSceneSelector(params.sceneId)) {
      const sceneCheck = await findSceneBySelector(params.sceneId, 'scene_set_render_config');
      if (!sceneCheck.ok) return sceneCheck.errorResult;
      const mapped = await mapSceneCheckToDbId(
        sceneCheck,
        'scene_set_render_config',
        projectCheck.project.id,
      );
      if (!mapped.ok) return mapped.errorResult;
      sceneGate = mapped;
    } else {
      const gate = await requireActiveSceneAsync('scene_set_render_config');
      if (!gate.ok) return gate.errorResult;
      sceneGate = { ok: true, dbSceneId: gate.sceneId, sceneLabel: gate.sceneId };
    }

    try {
      const { setSceneRenderConfig } = await import('../services/scene-render-config-service');
      const { configVersion } = setSceneRenderConfig(
        projectCheck.project.id,
        sceneGate.dbSceneId,
        validated,
      );
      return {
        success: true,
        action: 'scene_set_render_config',
        message: `Staged render config v${configVersion} for '${sceneGate.sceneLabel}' (gain ${validated.master_gain_db} dB, limiter ${validated.limiter.enabled ? 'on' : 'off'}) — run render_ensure to apply it`,
        changes: {
          sceneId: sceneGate.dbSceneId,
          config: validated,
          configVersion,
        },
        // The staged config now differs from the applied one — the cached
        // render is stale with respect to it until render_ensure runs.
        events: [
          makeDomainEvent('render:cache-stale', {
            sourceType: 'scene',
            sourceId: sceneGate.dbSceneId,
          }),
        ],
        nextSteps: [
          {
            description: 'Re-render the scene with the staged config',
            cli: `sas run render_ensure -p sceneId=${sceneGate.dbSceneId}`,
            mcp: { tool: 'render_ensure', args: { sceneId: sceneGate.dbSceneId } },
            priority: 'primary',
          },
        ],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        action: 'scene_set_render_config',
        message: `Failed to stage render config: ${msg}`,
        error: msg,
        remediation: mkRemediation('unknown', { retryable: true }),
      };
    }
  },
};

export const render_ensure: ToolDefinition = {
  name: 'render_ensure',
  scope: 'scene',
  deferLoading: true,
  // Async job — the event rides the TERMINAL payload (the registry exempts
  // the immediate { jobId } envelope from the event-contract check).
  emits: ['render:cache-updated'],
  cli: {
    command: 'render ensure',
    examples: [
      'sas run render_ensure',
      'sas run render_ensure -p sceneId=Chorus',
      'sas run render_ensure -p sceneId=Chorus -p bars=8',
    ],
  },
  description: `Re-render a scene through its staged mastering config (gain + limiter) and atomically commit the result to the render cache. Async job — the render holds the global render lock (decks stop; playback tools refuse until it finishes). BPM defaults to the project tempo (the engine transport wins at render time) and bars default to the scene's length_bars.

WHEN TO USE: After scene_set_render_config to apply the staged settings, or when the user wants the cached render refreshed through the mastering chain ("apply the new gain", "re-master the chorus").
WHEN NOT TO USE: For a quick audio preview use sas_render_preview. To just invalidate the cache without rendering now, use render_mark_stale.
INPUTS: sceneId (optional selector — defaults to the active scene), bpm (optional — defaults to project tempo), bars (optional — defaults to the scene's bar length).
OUTPUTS: immediate → { changes: { jobId, status, operation } }; completion (via wait_for_job) → { changes: { sceneId, filePath, renderId, appliedVersion, durationSeconds, bpm, bars } } with nextSteps → sas_render_preview, emitting render:cache-updated.`,
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: {
        type: 'string',
        description:
          'Scene selector — name, engine sceneId, or DB UUID. Optional; defaults to the active scene.',
      },
      bpm: {
        type: 'number',
        description: 'Render BPM hint. Optional — defaults to the project tempo; the engine transport BPM wins at render time.',
      },
      bars: {
        type: 'number',
        description: "Render length in bars. Optional — defaults to the scene's length_bars.",
      },
      dependsOn: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional jobIds this render depends on. The job queues until every dependency completes; on any failure the job cascade-fails.',
      },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('render_ensure');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const projectId = projectCheck.project.id;

    // Selector provided → resolve it; omitted → the active scene. Direct
    // helper calls keep the AST prereq graph honest.
    let sceneGate: { ok: true; dbSceneId: string; sceneLabel: string };
    if (hasSceneSelector(params.sceneId)) {
      const sceneCheck = await findSceneBySelector(params.sceneId, 'render_ensure');
      if (!sceneCheck.ok) return sceneCheck.errorResult;
      const mapped = await mapSceneCheckToDbId(sceneCheck, 'render_ensure', projectId);
      if (!mapped.ok) return mapped.errorResult;
      sceneGate = mapped;
    } else {
      const gate = await requireActiveSceneAsync('render_ensure');
      if (!gate.ok) return gate.errorResult;
      sceneGate = { ok: true, dbSceneId: gate.sceneId, sceneLabel: gate.sceneId };
    }
    const dbSceneId = sceneGate.dbSceneId;

    // Default bpm from the project tempo (the IPC path receives it from the
    // renderer; the tool resolves it itself). The mastering service treats it
    // as a hint — the engine's transport BPM wins at render time.
    const bpmRaw = params.bpm;
    let bpm = typeof bpmRaw === 'number' && Number.isFinite(bpmRaw) && bpmRaw > 0 ? bpmRaw : undefined;
    if (bpm === undefined) {
      const project = projectBindingService.getCurrentProject();
      bpm = typeof project?.tempo === 'number' && project.tempo > 0 ? project.tempo : 120;
    }

    const barsRaw = params.bars;
    let bars = typeof barsRaw === 'number' && Number.isFinite(barsRaw) && barsRaw > 0 ? barsRaw : undefined;
    // The scene row's length came from the retired music DB (D-672), whose read threw: 4 bars.
    if (bars === undefined) bars = 4;

    const depsRaw = params.dependsOn;
    const dependsOn = Array.isArray(depsRaw) && depsRaw.every((d) => typeof d === 'string')
      ? (depsRaw as string[])
      : undefined;

    const resolvedBpm = bpm;
    const resolvedBars = bars;

    return startAsyncJob(
      {
        toolName: 'render_ensure',
        metadata: { projectId, sceneId: dbSceneId, bpm: resolvedBpm, bars: resolvedBars },
        etaSeconds: { min: 15, max: 180 },
        blockingDownstream: ['play_scene'],
        resultLabel: 'mastered scene render',
        dependsOn,
        postCompletionNextSteps: () => [
          {
            description: 'Listen to the mastered render',
            cli: `sas preview ${dbSceneId}`,
            mcp: { tool: 'sas_render_preview', args: { sceneId: dbSceneId } },
            priority: 'primary',
          },
        ],
      },
      async (reportProgress) => {
        try {
          reportProgress(10, 'Rendering scene through the mastering chain…');
          const { reRenderSceneWithConfig } = await import(
            '../services/scene-render-mastering-service'
          );
          const result = await reRenderSceneWithConfig({
            projectId,
            sceneId: dbSceneId,
            bpm: resolvedBpm,
            bars: resolvedBars,
          });
          reportProgress(100, 'Render complete');
          return {
            ok: true,
            data: {
              success: true,
              action: 'render_ensure',
              message: `Rendered '${sceneGate.sceneLabel}' with mastering config v${result.appliedVersion} (${result.durationSeconds.toFixed(1)}s) → ${result.filePath}`,
              changes: {
                sceneId: dbSceneId,
                filePath: result.filePath,
                renderId: result.renderId,
                appliedVersion: result.appliedVersion,
                durationSeconds: result.durationSeconds,
                bpm: resolvedBpm,
                bars: resolvedBars,
              },
              events: [
                makeDomainEvent('render:cache-updated', {
                  sourceType: 'scene',
                  sourceId: dbSceneId,
                  renderPath: result.filePath,
                }),
              ],
            },
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { ok: false, error: `render_ensure failed: ${msg}` };
        }
      },
    );
  },
};

export const renderCacheTools: ToolDefinition[] = [
  render_get_status,
  render_mark_stale,
  render_cleanup_stale,
  scene_get_render_config,
  scene_set_render_config,
  render_ensure,
];
