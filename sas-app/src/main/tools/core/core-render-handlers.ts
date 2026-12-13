/**
 * S-643 (ADR 0006 amendment S-643 in sas-engine-core, RM7; mgmt's rulings Q1-Q7): the render-cache, mastering and
 * measurement tools on a project of the engine core. Tool = button: the legacy tools' inputs, `changes` keys, async
 * jobs and words (render-cache-tools.ts, measurement-tools.ts), over the core's render records
 * (core-render-records.ts), the scene's `app.renderConfig` meta (core-render-mastering.ts) and the core measurement
 * scope (mir/core-measurement-service.ts). Nothing here reads or writes the music database.
 *
 * Declared differences from the legacy replies:
 *   - `renderId` is the core's record name (its cache file name), not a uuid;
 *   - `configVersion` / `appliedVersion` are derived (Q2), with an additive `pending`; `-1` after undoing the first
 *     set of a mastered scene;
 *   - a config change is undoable (`render-config-undoable`, Q1);
 *   - `rf-1` is unsupported (no stem cache on core projects yet); `presetName` is null;
 *   - `sas_verify_outcome {goalId}` reads the goal's outcome from the core ledger's fold and records the verdict as ONE
 *     `goals.append` (`verdict.recorded`, plus `goal.achieved`; S-652, core/core-goal-handlers.ts).
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { validateSceneRenderConfig, type SceneRenderConfig } from '../../../shared/types/scene-render-config.types';
import { activeCoreDocument, peekCoreDocumentStore } from '../../services/core-document-runtime';
import { findCoreScene, findCoreTrack, type CoreClip, type CoreDocument, type CoreScene } from '../../services/core-document';
import { coreExportScene } from '../../services/core-scene-export';
import { coreRenderCacheClient, type CoreRenderEntry } from '../../services/core-render-records';
import {
  CoreMasteringError,
  getCoreSceneRenderConfig,
  reRenderCoreSceneWithConfig,
  setCoreSceneRenderConfig,
} from '../../services/core-render-mastering';
import { startAsyncJob } from '../../services/async-job-helper';
import { mkRemediation } from '../../services/next-steps-engine';
import { findSceneBySelector, findTrackBySelector } from '../lib/prerequisites';
import { coreGoalOutcome, recordCoreVerdict, runCoreGoalOperation } from './core-goal-handlers';
import type { CoreMeasureScopeDeps } from '../../services/mir/core-measurement-service';
import type { MeasureScopeResult } from '../../services/mir/measurement-service';
import type { ClauseScopeIds } from '../../services/mir/outcome-verifier';
import type { Thresholds } from '../../services/mir/thresholds';
import type { Measurement, MeasurementId } from '../../../shared/types/measurement.types';

/**
 * The measurement pieces, loaded at the first measurement (they pull the audio tool's analysers and their store, which
 * the rest of the core tool table must not load).
 */
async function measurementModules(): Promise<{
  M: (typeof import('../measurement-tools'))['_measurementToolInternals'];
  measureScopeCore: (typeof import('../../services/mir/core-measurement-service'))['measureScopeCore'];
  DEFAULT_SCENE_IDS: (typeof import('../../services/mir/measurement-service'))['DEFAULT_SCENE_IDS'];
  parseOutcomeSpec: (typeof import('../../services/mir/outcome-spec'))['parseOutcomeSpec'];
  verifyOutcome: (typeof import('../../services/mir/outcome-verifier'))['verifyOutcome'];
}> {
  const [tools, core, svc, spec, verifier] = await Promise.all([
    import('../measurement-tools'),
    import('../../services/mir/core-measurement-service'),
    import('../../services/mir/measurement-service'),
    import('../../services/mir/outcome-spec'),
    import('../../services/mir/outcome-verifier'),
  ]);
  return {
    M: tools._measurementToolInternals,
    measureScopeCore: core.measureScopeCore,
    DEFAULT_SCENE_IDS: svc.DEFAULT_SCENE_IDS,
    parseOutcomeSpec: spec.parseOutcomeSpec,
    verifyOutcome: verifier.verifyOutcome,
  };
}

/** `measurement-tools.ts`' failure envelope (the same words). */
function fail(action: string, message: string, category: Parameters<typeof mkRemediation>[0], extra?: Record<string, unknown>): OperationResult {
  return { success: false, action, message, error: message, remediation: mkRemediation(category, { reason: message }), ...(extra ? { changes: extra } : {}) };
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;

const NOT_LOADED = 'The project document is not loaded yet.';


function notLoaded(action: string): OperationResult {
  return {
    success: false,
    action,
    message: NOT_LOADED,
    error: 'project_not_loaded',
    remediation: mkRemediation('no_project_bound', { reason: NOT_LOADED, fix: 'Wait for the project to finish opening, then retry.', retryable: true }),
  };
}

function cacheFailure(action: string, what: string, error: string): OperationResult {
  return { success: false, action, message: `${what}: ${error}`, error, remediation: mkRemediation('unknown', { retryable: true }) };
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/** The scene a selector names, else loop-a's active one (the first scene when none is active). */
async function resolveScene(action: string, selector: unknown): Promise<{ ok: true; doc: CoreDocument; scene: CoreScene } | { ok: false; fail: OperationResult }> {
  const a = activeCoreDocument();
  if (!a) return { ok: false, fail: notLoaded(action) };
  const sel = str(selector);
  if (sel) {
    const found = await findSceneBySelector(sel, action);
    if (!found.ok) return { ok: false, fail: found.errorResult };
    const now = activeCoreDocument();
    const place = now ? findCoreScene(now.doc.project, found.sceneId) : null;
    if (!now || !place) return { ok: false, fail: { success: false, action, message: `Scene not found: ${sel}`, error: 'scene_not_found', remediation: mkRemediation('scene_not_found') } };
    return { ok: true, doc: now.doc, scene: place.scene };
  }
  const scene = coreExportScene(a.doc, null);
  if (!scene) {
    return { ok: false, fail: { success: false, action, message: 'No active scene', error: 'no_active_scene', remediation: mkRemediation('no_active_scene') } };
  }
  return { ok: true, doc: a.doc, scene };
}

function masteringFailure(action: string, err: unknown, what: string): OperationResult {
  const msg = err instanceof Error ? err.message : String(err);
  if (err instanceof CoreMasteringError && err.code === 'no_project') return notLoaded(action);
  if (err instanceof CoreMasteringError && err.code === 'scene_not_found') {
    return { success: false, action, message: msg, error: 'scene_not_found', remediation: mkRemediation('scene_not_found') };
  }
  return { success: false, action, message: `${what}: ${msg}`, error: msg, remediation: mkRemediation('unknown', { retryable: true }) };
}

/** Today's `render` view of a row: `{id, filePath, isStale, bpm, bars}`. */
function renderView(e: CoreRenderEntry | null): Record<string, unknown> | null {
  return e ? { id: e.name, filePath: e.outputPath, isStale: !e.fresh, bpm: e.bpm, bars: e.bars } : null;
}

// ---------------------------------------------------------------------------------------------------------------
// render_get_status / render_mark_stale / render_cleanup_stale
// ---------------------------------------------------------------------------------------------------------------

const renderGetStatus: Handler = async (params) => {
  const action = 'render_get_status';
  if (!activeCoreDocument()) return notLoaded(action);
  const client = coreRenderCacheClient();
  const sourceId = typeof params.sourceId === 'string' ? params.sourceId : '';
  const sourceType = params.sourceType === 'scene' || params.sourceType === 'transition' ? params.sourceType : null;
  if (sourceId && sourceType) {
    const r = await client.list(sourceId);
    if (!r.ok) return cacheFailure(action, 'Failed to read render cache', r.error);
    const render = renderView(r.data.entries[0] ?? null);
    return {
      success: true,
      action,
      message: render ? `Render ${render.isStale ? 'STALE' : 'fresh'}: ${String(render.filePath)}` : `No cached render for ${sourceType} ${sourceId}`,
      changes: { render },
    };
  }
  const r = await client.list();
  if (!r.ok) return cacheFailure(action, 'Failed to read render cache', r.error);
  const stats = r.data.stats;
  return { success: true, action, message: `${stats.totalCount} renders (${stats.staleCount} stale)`, changes: { stats } };
};

const renderMarkStale: Handler = async (params) => {
  const action = 'render_mark_stale';
  if (!activeCoreDocument()) return notLoaded(action);
  const sourceId = typeof params.sourceId === 'string' ? params.sourceId : '';
  const sourceType = params.sourceType === 'scene' || params.sourceType === 'transition' ? params.sourceType : null;
  if (!sourceId || !sourceType) {
    return {
      success: false,
      action,
      message: "render_mark_stale requires 'sourceId' and sourceType 'scene'|'transition'",
      error: 'invalid_params',
      remediation: mkRemediation('validation_failed', { retryable: false }),
    };
  }
  const r = await coreRenderCacheClient().markStale(sourceId, params.deleteFile === true);
  if (!r.ok) return cacheFailure(action, 'Failed to mark stale', r.error);
  const { markedCount, deleted } = r.data;
  return {
    success: true,
    action,
    message: `Marked ${markedCount} render(s) stale${deleted ? ' and deleted the WAV' : ''}`,
    changes: { markedCount, deleted },
    events: [makeDomainEvent('render:cache-stale', { sourceType, sourceId })],
  };
};

const renderCleanupStale: Handler = async () => {
  const action = 'render_cleanup_stale';
  const a = activeCoreDocument();
  if (!a) return notLoaded(action);
  const r = await coreRenderCacheClient().cleanupStale();
  if (!r.ok) return cacheFailure(action, 'Cleanup failed', r.error);
  const { deletedCount } = r.data;
  return {
    success: true,
    action,
    message: `Deleted ${deletedCount} stale render(s)`,
    changes: { deletedCount },
    events: [makeDomainEvent('render:cache-pruned', { projectId: a.doc.project.id, deletedCount })],
  };
};

// ---------------------------------------------------------------------------------------------------------------
// scene_get_render_config / scene_set_render_config / render_ensure
// ---------------------------------------------------------------------------------------------------------------

const sceneGetRenderConfig: Handler = async (params) => {
  const action = 'scene_get_render_config';
  const s = await resolveScene(action, params.sceneId);
  if (!s.ok) return s.fail;
  try {
    const snap = await getCoreSceneRenderConfig(s.scene.id);
    const label = s.scene.name;
    return {
      success: true,
      action,
      message: snap.isDefault
        ? `Scene '${label}' uses the default render config (never configured)`
        : `Render config for '${label}': gain ${snap.config.master_gain_db} dB, limiter ${snap.config.limiter.enabled ? 'on' : 'off'} (staged v${snap.configVersion}, applied v${snap.appliedVersion})`,
      changes: {
        sceneId: s.scene.id,
        config: snap.config,
        configVersion: snap.configVersion,
        appliedConfig: snap.appliedConfig,
        appliedVersion: snap.appliedVersion,
        isDefault: snap.isDefault,
        pending: snap.pending,
      },
    };
  } catch (err) {
    return masteringFailure(action, err, 'Failed to read render config');
  }
};

const sceneSetRenderConfig: Handler = async (params) => {
  const action = 'scene_set_render_config';
  let validated: SceneRenderConfig;
  try {
    validated = validateSceneRenderConfig(params.config);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      action,
      message: `Invalid render config: ${msg}`,
      error: msg,
      suggestion: 'Call scene_get_render_config to see the current (valid) shape, modify the fields you need, and pass the FULL object back.',
      remediation: mkRemediation('validation_failed', { retryable: false }),
    };
  }
  const s = await resolveScene(action, params.sceneId);
  if (!s.ok) return s.fail;
  try {
    const { configVersion, seq } = await setCoreSceneRenderConfig(s.scene.id, validated);
    return {
      success: true,
      action,
      message: `Staged render config v${configVersion} for '${s.scene.name}' (gain ${validated.master_gain_db} dB, limiter ${validated.limiter.enabled ? 'on' : 'off'}) — run render_ensure to apply it`,
      changes: { sceneId: s.scene.id, config: validated, configVersion, ...(seq !== null ? { coreSeq: seq } : { unchanged: true }) },
      events: [makeDomainEvent('render:cache-stale', { sourceType: 'scene', sourceId: s.scene.id })],
      nextSteps: [
        {
          description: 'Re-render the scene with the staged config',
          cli: `sas run render_ensure -p sceneId=${s.scene.id}`,
          mcp: { tool: 'render_ensure', args: { sceneId: s.scene.id } },
          priority: 'primary',
        },
      ],
    };
  } catch (err) {
    return masteringFailure(action, err, 'Failed to stage render config');
  }
};

const renderEnsure: Handler = async (params) => {
  const action = 'render_ensure';
  const s = await resolveScene(action, params.sceneId);
  if (!s.ok) return s.fail;
  const sceneId = s.scene.id;
  const bpmRaw = params.bpm;
  const bpm = typeof bpmRaw === 'number' && Number.isFinite(bpmRaw) && bpmRaw > 0 ? bpmRaw : s.doc.project.tempo;
  const barsRaw = params.bars;
  const bars = typeof barsRaw === 'number' && Number.isFinite(barsRaw) && barsRaw > 0 ? barsRaw : s.scene.lengthBars;
  const depsRaw = params.dependsOn;
  const dependsOn = Array.isArray(depsRaw) && depsRaw.every((d) => typeof d === 'string') ? (depsRaw as string[]) : undefined;
  return startAsyncJob(
    {
      toolName: action,
      metadata: { projectId: s.doc.project.id, sceneId, bpm, bars },
      etaSeconds: { min: 15, max: 180 },
      blockingDownstream: ['play_scene'],
      resultLabel: 'mastered scene render',
      dependsOn,
      postCompletionNextSteps: () => [
        {
          description: 'Listen to the mastered render',
          cli: `sas preview ${sceneId}`,
          mcp: { tool: 'sas_render_preview', args: { sceneId } },
          priority: 'primary',
        },
      ],
    },
    async (reportProgress) => {
      try {
        reportProgress(10, 'Rendering scene through the mastering chain…');
        const result = await reRenderCoreSceneWithConfig({ sceneId, bpm, bars });
        reportProgress(100, 'Render complete');
        return {
          ok: true,
          data: {
            success: true,
            action,
            message: `Rendered '${s.scene.name}' with mastering config v${result.appliedVersion} (${result.durationSeconds.toFixed(1)}s) → ${result.filePath}`,
            changes: {
              sceneId,
              filePath: result.filePath,
              renderId: result.renderId,
              appliedVersion: result.appliedVersion,
              durationSeconds: result.durationSeconds,
              bpm,
              bars,
            },
            events: [makeDomainEvent('render:cache-updated', { sourceType: 'scene', sourceId: sceneId, renderPath: result.filePath })],
          },
        };
      } catch (err) {
        return { ok: false, error: `render_ensure failed: ${err instanceof Error ? err.message : String(err)}` };
      }
    }
  );
};

// ---------------------------------------------------------------------------------------------------------------
// sas_measure / sas_verify_outcome
// ---------------------------------------------------------------------------------------------------------------

interface CoreScope {
  sceneId: string;
  trackId: string | null;
}

/** A scope from the selectors: a track implies its scene; neither: loop-a's active scene. */
async function resolveScope(action: string, sceneSel: string | undefined, trackSel: string | undefined): Promise<{ ok: true; scope: CoreScope } | { ok: false; fail: OperationResult }> {
  const a = activeCoreDocument();
  if (!a) return { ok: false, fail: notLoaded(action) };
  let sceneId: string | null = null;
  if (sceneSel !== undefined) {
    const s = await resolveScene(action, sceneSel);
    if (!s.ok) return s;
    sceneId = s.scene.id;
  }
  if (trackSel !== undefined) {
    const found = await findTrackBySelector(trackSel, action);
    if (!found.ok) return { ok: false, fail: found.errorResult };
    const now = activeCoreDocument();
    const place = now ? findCoreTrack(now.doc.project, found.trackId) : null;
    if (!place) return { ok: false, fail: fail(action, `track '${found.trackName}' is not a track of a scene in this project`, 'track_not_found') };
    if (sceneId !== null && place.scene.id !== sceneId) return { ok: false, fail: fail(action, `track '${found.trackName}' is not in that scene`, 'track_not_found') };
    return { ok: true, scope: { sceneId: place.scene.id, trackId: found.trackId } };
  }
  if (sceneId === null) {
    const s = await resolveScene(action, undefined);
    if (!s.ok) return s;
    sceneId = s.scene.id;
  }
  return { ok: true, scope: { sceneId, trackId: null } };
}

export interface CoreMeasureDepsSource {
  build(doc: CoreDocument, thresholds: Thresholds): Promise<CoreMeasureScopeDeps>;
}

const DEFAULT_SOURCE: CoreMeasureDepsSource = {
  async build(doc: CoreDocument, thresholds: Thresholds): Promise<CoreMeasureScopeDeps> {
    return {
      doc,
      thresholds,
      async engine() {
        const { getSharedEngine } = await import('../../../audio-engine/engine-client');
        return getSharedEngine();
      },
      async sampleRate() {
        const { getEngineSampleRate } = await import('../../services/engine-sample-rate');
        return getEngineSampleRate();
      },
      async clips(clipIds: readonly string[]): Promise<CoreClip[]> {
        const store = peekCoreDocumentStore();
        if (!store) return [];
        const r = await store.getClips(clipIds);
        return r.ok ? r.data : [];
      },
      cache: coreRenderCacheClient(),
    };
  },
};

let source: CoreMeasureDepsSource = DEFAULT_SOURCE;

/** Test seam (null: the defaults). */
export function _setCoreMeasureDepsForTests(next: CoreMeasureDepsSource | null): void {
  source = next ?? DEFAULT_SOURCE;
}

const sasMeasure: Handler = async (params) => {
  const action = 'sas_measure';
  const { M, measureScopeCore, DEFAULT_SCENE_IDS } = await measurementModules();
  const idsParse = M.parseIds(params.ids);
  if (!idsParse.ok) return M.fail(action, idsParse.message, 'validation_failed');
  const resolved = await resolveScope(action, nonEmpty(params.sceneId), nonEmpty(params.trackId));
  if (!resolved.ok) return resolved.fail;
  const scope = resolved.scope;
  const thresholdsLoad = M.loadThresholdsOrFail(action);
  if (!thresholdsLoad.ok) return thresholdsLoad.errorResult;
  const ids: MeasurementId[] =
    idsParse.ids ?? (scope.trackId === null ? [...DEFAULT_SCENE_IDS] : [...DEFAULT_SCENE_IDS.filter((id) => id !== 'midi-1'), 'rf-1' as const]);
  const a = activeCoreDocument();
  if (!a) return notLoaded(action);
  const deps = await source.build(a.doc, thresholdsLoad.thresholds);
  const result: MeasureScopeResult = await measureScopeCore({ sceneId: scope.sceneId, trackId: scope.trackId, ids, render: params.render !== false }, deps);
  const okCount = result.measurements.filter((m) => m.status === 'ok').length;
  return {
    success: true,
    action,
    message: `Measured ${okCount}/${result.measurements.length} (${result.measurements.map((m) => `${m.id}:${m.status}`).join(', ')})`,
    changes: {
      scope,
      measurements: result.measurements.map(M.measurementView),
      render: M.renderView(result.render),
      thresholdsVersion: thresholdsLoad.thresholds.version,
    },
  };
};

const sasVerifyOutcome: Handler = async (params) => {
  const action = 'sas_verify_outcome';
  const hasOutcome = params.outcome !== undefined && params.outcome !== null && params.outcome !== '';
  const goalId = typeof params.goalId === 'string' && params.goalId.trim() !== '' ? params.goalId.trim() : null;
  if (hasOutcome === (goalId !== null)) return fail(action, 'give exactly one of outcome (an outcome-1 spec) or goalId', 'validation_failed');
  let rawOutcome: unknown = params.outcome;
  if (goalId !== null) {
    const lookup = await coreGoalOutcome(goalId);
    if (!lookup.ok) return fail(action, `goal ${goalId}: ${lookup.reason}`, 'validation_failed');
    rawOutcome = lookup.outcome;
  }
  const { M, measureScopeCore, parseOutcomeSpec, verifyOutcome } = await measurementModules();
  const parsed = parseOutcomeSpec(rawOutcome);
  if (!parsed.ok) return M.fail(action, `the outcome is not a valid outcome-1 spec: ${parsed.errors.join('; ')}`, 'validation_failed', { errors: parsed.errors });
  const spec = parsed.spec;
  const thresholdsLoad = M.loadThresholdsOrFail(action);
  if (!thresholdsLoad.ok) return thresholdsLoad.errorResult;
  const thresholds = thresholdsLoad.thresholds;
  const defaultScene = nonEmpty(params.sceneId);
  const defaultTrack = nonEmpty(params.trackId);
  const clauseScopes: CoreScope[] = [];
  for (const clause of spec.clauses) {
    const sceneSel = nonEmpty(clause.scope?.scene) ?? defaultScene;
    const trackSel = nonEmpty(clause.scope?.track) ?? (clause.scope?.scene !== undefined ? undefined : defaultTrack);
    const r = await resolveScope(action, sceneSel, trackSel);
    if (!r.ok) return r.fail;
    clauseScopes.push(r.scope);
  }
  const byScope = new Map<string, { scope: CoreScope; ids: Set<MeasurementId> }>();
  spec.clauses.forEach((_c, index) => {
    const scope = clauseScopes[index];
    const key = `${scope.sceneId}\n${scope.trackId ?? ''}`;
    const entry = byScope.get(key) ?? { scope, ids: new Set<MeasurementId>() };
    for (const id of M.idsForClause(spec, index)) entry.ids.add(id);
    byScope.set(key, entry);
  });
  const a = activeCoreDocument();
  if (!a) return notLoaded(action);
  const deps = await source.build(a.doc, thresholds);
  const measurements: Measurement[] = [];
  const renders: Array<Record<string, unknown>> = [];
  for (const { scope, ids } of byScope.values()) {
    if (ids.size === 0) continue;
    const result = await measureScopeCore({ sceneId: scope.sceneId, trackId: scope.trackId, ids: [...ids], render: params.render !== false }, deps);
    measurements.push(...result.measurements);
    if (result.render) renders.push({ sceneId: scope.sceneId, trackId: scope.trackId, ...result.render });
  }
  const scopes: ClauseScopeIds[] = clauseScopes.map((s) => ({ sceneId: s.sceneId, trackId: s.trackId }));
  const verification = verifyOutcome({ spec, measurements, thresholds, scopes });
  // S-652: a goal's verdict goes into its ledger; a ledger failure never hides the verdict (legacy's rule).
  const goalRecord =
    goalId === null
      ? undefined
      : await recordCoreVerdict(goalId, {
          verdict: verification.verdict,
          reason: verification.reason,
          thresholdsVersion: verification.thresholdsVersion,
          summary: { ...verification.summary },
          clauses: verification.clauses.map((c) => ({
            label: c.label,
            kind: c.clause.kind,
            mode: c.clause.mode,
            status: c.status,
            ...(c.reason ? { reason: c.reason } : {}),
          })),
          measurementIds: [...new Set(measurements.map((m) => m.id))],
        });
  return {
    success: true,
    action,
    message: `Outcome ${verification.verdict}: ${verification.reason}`,
    changes: {
      verdict: verification.verdict,
      reason: verification.reason,
      summary: verification.summary,
      clauses: verification.clauses.map((c, index) => ({
        label: c.label,
        kind: c.clause.kind,
        mode: c.clause.mode,
        status: c.status,
        ...(c.reason ? { reason: c.reason } : {}),
        scope: scopes[index],
        evidence: c.evidence,
      })),
      measurements: measurements.map(M.measurementView),
      renders,
      thresholdsVersion: verification.thresholdsVersion,
      ...(spec.sentence ? { sentence: spec.sentence } : {}),
      ...(goalId !== null ? { goalId, goalRecord } : {}),
    },
  };
};

/** The eight S-643 tools' core handlers (core-tool-handlers.ts spreads them into CORE_TOOL_HANDLERS). */
export const CORE_RENDER_TOOL_HANDLERS: Readonly<Record<string, Handler>> = {
  render_get_status: renderGetStatus,
  render_mark_stale: renderMarkStale,
  render_cleanup_stale: renderCleanupStale,
  scene_get_render_config: sceneGetRenderConfig,
  scene_set_render_config: sceneSetRenderConfig,
  render_ensure: renderEnsure,
  sas_measure: sasMeasure,
  sas_verify_outcome: async (params) => {
    if (typeof params.goalId !== 'string' || !params.goalId.trim()) return sasVerifyOutcome(params);
    try { return await runCoreGoalOperation(() => sasVerifyOutcome(params)); }
    catch (err: unknown) { return fail('sas_verify_outcome', err instanceof Error ? err.message : String(err), 'validation_failed'); }
  },
};
