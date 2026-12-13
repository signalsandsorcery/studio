/**
 * S-389 (Chat-to-DAW M0, track B): the judge's two tools.
 *
 * `sas_measure` — typed Measurement envelopes for a scene (or one track): structural-1 and midi-1 from
 * the DB, lufs-1 / silence-1 / tempo-1 / key-1 from ONE honest eval render (`eval/mix-honest-v1`: no
 * normalise, no limiter, so loudness is real and clipping can fire), rf-1 from a track's honest stem.
 *
 * `sas_verify_outcome` — the verify leg an agent MUST call before it says "done": an outcome-1 spec
 * (inline, or a goal's by `goalId` once the goal ledger lands) → measurements of every scope its
 * clauses name → the pure verifier → achieved | partial | failed with per-clause evidence (measured
 * value, threshold, measurement id, status). Tolerances come only from resources/mir/thresholds-v1.json.
 *
 * Neither tool is `readOnly`: an honest render is an engine render and every envelope is written to
 * the `measurements` table. Neither is `irreversible`: they change nothing the user made. Both run
 * synchronously like `sas_audition` (one render, typically 5-30 s, inside the CLI's 300 s budget).
 * Project-scoped and on the default surface: the outside door (CLI / HTTP) is M0's agent door; the
 * in-app chat's scene surface is unchanged.
 */


import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import {
  MEASUREMENT_IDS,
  isMeasurementId,
  type Measurement,
  type MeasurementId,
} from '../../shared/types/measurement.types';
import { M0_VERIFIABLE_CLAUSE_KINDS, OUTCOME_1_JSON_SCHEMA, type OutcomeSpec } from '../../shared/types/outcome.types';
import { mkRemediation } from '../services/next-steps-engine';
import { getGoalOutcomeResolver, getGoalVerdictRecorder } from '../services/mir/goal-outcome-seam';
import {
  DEFAULT_SCENE_IDS,
  measureScope,
  type MeasureScopeDeps,
  type MeasureScopeResult,
  type RenderReport,
} from '../services/mir/measurement-service';
import { parseOutcomeSpec } from '../services/mir/outcome-spec';
import { CLAUSE_EVIDENCE, verifyOutcome, type ClauseScopeIds } from '../services/mir/outcome-verifier';
import { getThresholds, type Thresholds } from '../services/mir/thresholds';
import { findSceneBySelector, findTrackBySelector, requireActiveScene, requireProjectAsync } from './lib/prerequisites';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

// ---------------------------------------------------------------------------
// Shared plumbing
// ---------------------------------------------------------------------------

/** A resolved scope: DB scene id, DB track id + live engine id for a track. */
interface ResolvedScope {
  sceneId: string;
  trackId: string | null;
  engineTrackId: string | null;
}

type ScopeResolution = { ok: true; scope: ResolvedScope } | { ok: false; errorResult: OperationResult };

function fail(action: string, message: string, category: Parameters<typeof mkRemediation>[0], extra?: Record<string, unknown>): OperationResult {
  return {
    success: false,
    action,
    message,
    error: message,
    remediation: mkRemediation(category, { reason: message }),
    ...(extra ? { changes: extra } : {}),
  };
}

/**
 * Finish a scope after the selectors resolved (the prerequisites helpers are called DIRECTLY in each
 * handler, so the prereq-graph AST walker attributes them): a track's DB row and scene, project-scoped.
 */
async function finishScope(
  action: string,
  projectId: string,
  sceneId: string | null,
  engineTrack: { trackId: string; trackName: string } | null
): Promise<ScopeResolution> {
  if (engineTrack === null) {
    if (sceneId === null) return { ok: false, errorResult: fail(action, 'no scene to measure', 'no_active_scene') };
    return { ok: true, scope: { sceneId, trackId: null, engineTrackId: null } };
  }
  // A core project takes core/core-render-handlers. The track's scene came from its retired music-DB row (D-672).
  throw new LegacyDatabaseRetiredError(`${action}: ${engineTrack.trackName} in ${projectId}`);
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/** The production dependencies of measureScope: the legacy route's music DB, retired (D-672). Core: core-render-handlers. */
async function productionDeps(_thresholds: Thresholds): Promise<MeasureScopeDeps> {
  throw new LegacyDatabaseRetiredError('measurement: measure scope');
}

function loadThresholdsOrFail(action: string): { ok: true; thresholds: Thresholds } | { ok: false; errorResult: OperationResult } {
  try {
    return { ok: true, thresholds: getThresholds() };
  } catch (err) {
    return {
      ok: false,
      errorResult: fail(action, `the measurement thresholds could not be read: ${err instanceof Error ? err.message : String(err)}`, 'unknown'),
    };
  }
}

/** `ids` arrives as an array, a JSON array string or a comma list (CLI). */
function parseIds(raw: unknown): { ok: true; ids: MeasurementId[] | null } | { ok: false; message: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, ids: null };
  let list: unknown = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (text.startsWith('[')) {
      try {
        list = JSON.parse(text);
      } catch {
        return { ok: false, message: 'ids is not a valid JSON array' };
      }
    } else {
      list = text.split(',').map((s) => s.trim()).filter((s) => s !== '');
    }
  }
  if (!Array.isArray(list)) return { ok: false, message: 'ids must be an array of measurement ids' };
  const bad = list.filter((id) => !isMeasurementId(id));
  if (bad.length > 0) return { ok: false, message: `unknown measurement id(s): ${bad.map(String).join(', ')} (known: ${MEASUREMENT_IDS.join(', ')})` };
  return { ok: true, ids: list as MeasurementId[] };
}

/** The agent-facing view of one envelope (the full envelope minus nothing but noise). */
function measurementView(m: Measurement): Record<string, unknown> {
  return {
    id: m.id,
    status: m.status,
    values: m.values,
    confidence: m.confidence,
    ...(m.reason ? { reason: m.reason } : {}),
    subject: m.subject,
    producedBy: m.producedBy,
    params: m.params,
    paramsHash: m.paramsHash,
    noiseFloor: m.noiseFloor,
    measuredAt: m.measuredAt,
  };
}

function renderView(render: RenderReport | null): Record<string, unknown> | null {
  return render ? { ...render } : null;
}

// ---------------------------------------------------------------------------
// sas_measure
// ---------------------------------------------------------------------------

export const sas_measure: ToolDefinition = {
  name: 'sas_measure',
  // mgmt (S-389 follow-up): logged as intents (not readOnly) but measurements are derived data the UI doesn't show —
  // no legacy full reload + panel re-adopt per call (an agent measuring in a loop would remount every panel).
  uiReload: false,
  scope: 'project',
  cli: {
    command: 'measure',
    examples: [
      'sas measure',
      'sas measure --scene-id Chorus --ids lufs-1,tempo-1,key-1',
      'sas measure --track-id Bass --ids structural-1,rf-1',
      'sas measure --render false',
    ],
  },
  description: `Measure a scene (or one track) objectively: typed Measurement envelopes {id, subject, producedBy, params, paramsHash, status, values, confidence, noiseFloor}.

WHEN TO USE: To read what a scene IS and how it SOUNDS before or after a change — tempo, key, loudness, clipping, silence, roles, plugins, presets, sample categories. sas_verify_outcome uses the same measurements; call this to look, call that to judge.
IDS: structural-1 (DB facts: bars, meter, bpm, contract key, genre, roles, tracks[] with role/pluginId/instrumentName/presetName/hasNotes, sample category/tags/origin), midi-1 (chordKey from the contract chords, chord/note consistency), lufs-1 (integratedLufs, samplePeakDb, truePeakDbtp, lra, preTrimPeakDb, appliedTrimDb), silence-1 (peakDb, integratedLufs), tempo-1 (bpm), key-1 (key {tonic, mode}, correlation), rf-1 (rhythm features of a track's honest stem; track only), kp-2 (not wired yet).
AUDIO: lufs-1/silence-1/tempo-1/key-1 come from ONE honest render (recipe eval/mix-honest-v1: faders and pans as authored, NO normalisation, NO limiter; levels are un-trimmed, so clipping is visible). Takes one render (5-30 s). render=false never renders: audio ids then come from cached envelopes of the scene as it is now, or read unsupported.
INPUTS: sceneId (optional; default the active scene), trackId (optional track selector: measure one track), ids (optional array; default structural-1, midi-1, lufs-1, silence-1, tempo-1, key-1, plus rf-1 with a track), render (optional bool, default true).
OUTPUTS: { changes: { scope: {sceneId, trackId}, measurements: [envelope…], render: {recipe, preTrimPeakDb, appliedTrimDb, durationSeconds, warnings} | {status, reason} | null } }. status: ok | insufficient_signal (nothing to measure, e.g. silence) | unsupported (this build/engine cannot) | error.`,
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: { type: 'string', description: 'Scene selector (name or id); default the active scene' },
      trackId: { type: 'string', description: 'Track selector: measure only this track (its scene is implied)' },
      ids: {
        type: 'array',
        items: { type: 'string', enum: [...MEASUREMENT_IDS] },
        description: 'Measurement ids (default structural-1, midi-1, lufs-1, silence-1, tempo-1, key-1; rf-1 with a track)',
      },
      render: { type: 'boolean', description: 'false = never render; audio ids from cache only. Default true.' },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'sas_measure';
    const projectCheck = await requireProjectAsync(action);
    if (!projectCheck.ok) return projectCheck.errorResult;
    const projectId = projectCheck.project.id;

    const idsParse = parseIds(params.ids);
    if (!idsParse.ok) return fail(action, idsParse.message, 'validation_failed');

    const sceneSelector = nonEmpty(params.sceneId);
    const trackSelector = nonEmpty(params.trackId);
    let sceneId: string | null = null;
    if (sceneSelector !== undefined) {
      const selected = await findSceneBySelector(sceneSelector, action);
      if (!selected.ok) return selected.errorResult;
      sceneId = selected.dbSceneId ?? selected.sceneName;
    }
    let engineTrack: { trackId: string; trackName: string } | null = null;
    if (trackSelector !== undefined) {
      const track = await findTrackBySelector(trackSelector, action);
      if (!track.ok) return track.errorResult;
      engineTrack = { trackId: track.trackId, trackName: track.trackName };
    }
    if (sceneId === null && engineTrack === null) {
      const active = requireActiveScene(action);
      if (!active.ok) return active.errorResult;
      sceneId = active.sceneId;
    }
    const resolved = await finishScope(action, projectId, sceneId, engineTrack);
    if (!resolved.ok) return resolved.errorResult;
    const scope = resolved.scope;

    const thresholdsLoad = loadThresholdsOrFail(action);
    if (!thresholdsLoad.ok) return thresholdsLoad.errorResult;

    const ids = idsParse.ids ?? (scope.trackId === null ? [...DEFAULT_SCENE_IDS] : [...DEFAULT_SCENE_IDS.filter((id) => id !== 'midi-1'), 'rf-1' as const]);
    const deps = await productionDeps(thresholdsLoad.thresholds);
    const result = await measureScope(
      { projectId, sceneId: scope.sceneId, trackId: scope.trackId, engineTrackId: scope.engineTrackId, ids, render: params.render !== false },
      deps
    );
    const okCount = result.measurements.filter((m) => m.status === 'ok').length;
    return {
      success: true,
      action,
      message: `Measured ${okCount}/${result.measurements.length} (${result.measurements.map((m) => `${m.id}:${m.status}`).join(', ')})`,
      changes: {
        scope: { sceneId: scope.sceneId, trackId: scope.trackId },
        measurements: result.measurements.map(measurementView),
        render: renderView(result.render),
        thresholdsVersion: thresholdsLoad.thresholds.version,
      },
    };
  },
};

// ---------------------------------------------------------------------------
// sas_verify_outcome
// ---------------------------------------------------------------------------

/** The measurement ids a clause's evidence needs (only for kinds M0 decides). */
function idsForClause(spec: OutcomeSpec, index: number): MeasurementId[] {
  const clause = spec.clauses[index];
  if (!M0_VERIFIABLE_CLAUSE_KINDS.has(clause.kind)) return [];
  const allowed = CLAUSE_EVIDENCE[clause.kind];
  return clause.evidence.map((e) => e.id).filter((id) => allowed?.has(id) === true);
}

function scopeKey(scope: ResolvedScope): string {
  return `${scope.sceneId}\n${scope.trackId ?? ''}`;
}

export const sas_verify_outcome: ToolDefinition = {
  name: 'sas_verify_outcome',
  // mgmt (S-389 follow-up): logged as intents (not readOnly) but measurements are derived data the UI doesn't show —
  // no legacy full reload + panel re-adopt per call (an agent measuring in a loop would remount every panel).
  uiReload: false,
  scope: 'project',
  cli: {
    command: 'verify-outcome',
    examples: [
      `sas verify-outcome --outcome '{"version":"outcome-1","clauses":[{"kind":"bars","mode":"required","evidence":[{"id":"structural-1","field":"bars","op":"eq","value":16}]}]}'`,
      `sas verify-outcome --scene-id Chorus --outcome '{"version":"outcome-1","clauses":[{"kind":"no_clipping","mode":"required","evidence":[{"id":"lufs-1","field":"preTrimPeakDb","op":"lte","ref":"thresholds-v1:clipping.max_pre_trim_peak_db"}]}]}'`,
      'sas verify-outcome --goal-id g-123',
    ],
  },
  description: `Verify an outcome-1 spec against MEASURED evidence → verdict achieved | partial | failed, with per-clause evidence. Call this BEFORE telling the user a goal is done.

WHEN TO USE: After working a goal with objective constraints (bars, meter, tempo, key, loudness, no clipping, no silence, a role present, provenance). Write the outcome from the user's sentence, then verify; report the verdict and the evidence, never a guess.
SPEC (outcome-1): { version: "outcome-1", sentence?, clauses: [ { kind, mode: required|forbidden|preferred, scope?: {scene?, track?}, evidence: [ { id: <measurement id>, field: <dotted path into values, "a[].b" projects arrays>, op: eq|ne|lt|lte|gt|gte|approx|in|not_in|contains|not_contains|matches|key_eq|exists, value | ref: "thresholds-v1:<path>" } ], satisfy?: all|any|k_of_n, k?, min_confidence?, structural_only_ok? } ] }.
M0 DECIDES: bars, meter (structural-1); tempo (tempo-1, structural-1 bpm); key (key-1, structural-1 key, midi-1 chordKey; use key_eq); loudness (lufs-1); no_clipping (lufs-1 preTrimPeakDb vs ref thresholds-v1:clipping.max_pre_trim_peak_db); no_silence (silence-1 peakDb vs ref thresholds-v1:silence.max_peak_db); role_present (structural-1 roles contains <role>); provenance (structural-1 tracks[].pluginId / tracks[].sampleOrigin / …). Other kinds read unknown (not verifiable yet). approx takes its tolerance from the thresholds file (tempo-1 bpm ±1.5 incl. half/double time).
RULES: unknown evidence never fails — it caps the verdict at partial. Tempo/key satisfied only by structural (DB) evidence read unknown unless structural_only_ok: true. preferred clauses never move the verdict.
INPUTS: outcome (the spec, object or JSON text) OR goalId (a goal's stored outcome; needs the goal ledger), sceneId / trackId (the default scope for clauses without scope; default the active scene), render (bool, default true; false = cached audio measurements only).
OUTPUTS: { changes: { verdict, reason, summary, clauses: [{label, status: satisfied|unsatisfied|unknown, reason?, evidence: [{measurementId, status: pass|fail|unknown, measured, expected, tolerance?, thresholdRef?, measurementStatus, confidence, reason?}]}], measurements: [envelope…], renders: [...], thresholdsVersion } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      outcome: {
        ...OUTCOME_1_JSON_SCHEMA,
        description: 'The outcome-1 spec (object, or its JSON text). Give this OR goalId.',
      },
      goalId: { type: 'string', description: "A goal whose stored outcome to verify (the goal ledger's id). Give this OR outcome." },
      sceneId: { type: 'string', description: 'Default scene for clauses without scope.scene (default the active scene)' },
      trackId: { type: 'string', description: 'Default track for clauses without scope (default: the whole scene)' },
      render: { type: 'boolean', description: 'false = never render; acoustic evidence from cached measurements only. Default true.' },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'sas_verify_outcome';
    const projectCheck = await requireProjectAsync(action);
    if (!projectCheck.ok) return projectCheck.errorResult;
    const projectId = projectCheck.project.id;

    const hasOutcome = params.outcome !== undefined && params.outcome !== null && params.outcome !== '';
    const goalId = typeof params.goalId === 'string' && params.goalId.trim() !== '' ? params.goalId.trim() : null;
    if (hasOutcome === (goalId !== null)) {
      return fail(action, 'give exactly one of outcome (an outcome-1 spec) or goalId', 'validation_failed');
    }
    let rawOutcome: unknown = params.outcome;
    if (goalId !== null) {
      const resolver = getGoalOutcomeResolver();
      if (!resolver) {
        return fail(action, 'goalId needs the goal ledger, which is not available in this build — pass the outcome inline', 'unsupported_value');
      }
      const lookup = await resolver(goalId, projectId);
      if (!lookup.ok) return fail(action, `goal ${goalId}: ${lookup.reason}`, 'validation_failed');
      rawOutcome = lookup.outcome;
    }
    const parsed = parseOutcomeSpec(rawOutcome);
    if (!parsed.ok) {
      return fail(action, `the outcome is not a valid outcome-1 spec: ${parsed.errors.join('; ')}`, 'validation_failed', { errors: parsed.errors });
    }
    const spec = parsed.spec;

    const thresholdsLoad = loadThresholdsOrFail(action);
    if (!thresholdsLoad.ok) return thresholdsLoad.errorResult;
    const thresholds = thresholdsLoad.thresholds;

    // The default scope, then each clause's own.
    // A clause naming its own scene does not inherit the default track.
    const defaultSceneSelector = nonEmpty(params.sceneId);
    const defaultTrackSelector = nonEmpty(params.trackId);
    const clauseScopes: ResolvedScope[] = [];
    for (const clause of spec.clauses) {
      const sceneSelector = nonEmpty(clause.scope?.scene) ?? defaultSceneSelector;
      const trackSelector = nonEmpty(clause.scope?.track) ?? (clause.scope?.scene !== undefined ? undefined : defaultTrackSelector);
      let sceneId: string | null = null;
      if (sceneSelector !== undefined) {
        const selected = await findSceneBySelector(sceneSelector, action);
        if (!selected.ok) return selected.errorResult;
        sceneId = selected.dbSceneId ?? selected.sceneName;
      }
      let engineTrack: { trackId: string; trackName: string } | null = null;
      if (trackSelector !== undefined) {
        const track = await findTrackBySelector(trackSelector, action);
        if (!track.ok) return track.errorResult;
        engineTrack = { trackId: track.trackId, trackName: track.trackName };
      }
      if (sceneId === null && engineTrack === null) {
        const active = requireActiveScene(action);
        if (!active.ok) return active.errorResult;
        sceneId = active.sceneId;
      }
      const resolved = await finishScope(action, projectId, sceneId, engineTrack);
      if (!resolved.ok) return resolved.errorResult;
      clauseScopes.push(resolved.scope);
    }

    // Measure every distinct scope once, with the union of the ids its clauses need.
    const byScope = new Map<string, { scope: ResolvedScope; ids: Set<MeasurementId> }>();
    spec.clauses.forEach((_clause, index) => {
      const scope = clauseScopes[index];
      const key = scopeKey(scope);
      const entry = byScope.get(key) ?? { scope, ids: new Set<MeasurementId>() };
      for (const id of idsForClause(spec, index)) entry.ids.add(id);
      byScope.set(key, entry);
    });
    const deps = await productionDeps(thresholds);
    const measurements: Measurement[] = [];
    const renders: Array<Record<string, unknown>> = [];
    for (const { scope, ids } of byScope.values()) {
      if (ids.size === 0) continue;
      const result: MeasureScopeResult = await measureScope(
        {
          projectId,
          sceneId: scope.sceneId,
          trackId: scope.trackId,
          engineTrackId: scope.engineTrackId,
          ids: [...ids],
          render: params.render !== false,
        },
        deps
      );
      measurements.push(...result.measurements);
      if (result.render) renders.push({ sceneId: scope.sceneId, trackId: scope.trackId, ...result.render });
    }

    const scopes: ClauseScopeIds[] = clauseScopes.map((s) => ({ sceneId: s.sceneId, trackId: s.trackId }));
    const verification = verifyOutcome({ spec, measurements, thresholds, scopes });
    // A goal's verdict goes into its ledger (verdict.recorded; goal.achieved when achieved). A ledger failure never
    // hides the verdict: it is reported beside it.
    let goalRecord: { recorded: boolean; error?: string } | undefined;
    if (goalId !== null) {
      const recordVerdict = getGoalVerdictRecorder();
      if (recordVerdict) {
        try {
          recordVerdict(goalId, projectId, {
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
          goalRecord = { recorded: true };
        } catch (err: unknown) {
          goalRecord = { recorded: false, error: err instanceof Error ? err.message : String(err) };
        }
      } else {
        goalRecord = { recorded: false, error: 'the goal ledger recorder is not wired' };
      }
    }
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
        measurements: measurements.map(measurementView),
        renders,
        thresholdsVersion: verification.thresholdsVersion,
        ...(goalId !== null ? { goalId, goalRecord } : {}),
        ...(spec.sentence ? { sentence: spec.sentence } : {}),
      },
    };
  },
};

export const measurementTools: ToolDefinition[] = [sas_measure, sas_verify_outcome];

/** S-643: the shared pieces the core handlers (core/core-render-handlers.ts) reuse, so both routes answer alike. */
export const _measurementToolInternals = { fail, parseIds, measurementView, renderView, idsForClause, loadThresholdsOrFail, nonEmpty, scopeKey };
