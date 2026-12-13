/**
 * S-389: measure one scope (a scene, or one track of it) — the orchestration behind `sas_measure`
 * and `sas_verify_outcome`.
 *
 *   structural-1 / midi-1 → pure DB readers (always fresh; they are cheap and exact)
 *   lufs-1 / silence-1 / tempo-1 / key-1 → ONE honest render (`eval/mix-honest-v1`) analysed by
 *     sas-audio-tool — or, with `render: false`, the newest cached envelopes of this scope (none →
 *     `unsupported`: nothing was measured and nothing may be rendered)
 *   rf-1 → the track's honest stem (`eval/stems-honest-v1`, track scope only)
 *   kp-2 → not wired in M0 (`unsupported`)
 * Dependencies are injected (engine, DB, analyzers, device rate) so the whole flow is testable
 * without the native binaries.
 */

import type Database from 'better-sqlite3';

import type { PerformanceDeckRenderOptions } from '../../../audio-engine/engine-client';
import {
  EVAL_MIX_HONEST_RECIPE,
  type Measurement,
  type MeasurementId,
  type MeasurementSubject,
} from '../../../shared/types/measurement.types';
import { DEFAULT_TIME_SIGNATURE } from '../../../shared/utils/time-signature';
import { measureHonestRender, measureTrackRhythm, RENDER_MEASUREMENT_IDS, type AcousticAnalyzers } from './acoustic-measurements';
import { renderHonestMix, type HonestRenderEngine, type HonestRenderOutcome } from './eval-render';
import { failedMeasurement } from './measurement-envelope';
import { latestMeasurements, saveMeasurement } from './measurement-store';
import { measureMidi } from './midi-measurement';
import { measureStructural } from './structural-measurement';
import type { Thresholds } from './thresholds';

/** The ids M0 can actually produce (kp-2 is named, not wired). */
export const M0_MEASURABLE_IDS: readonly MeasurementId[] = [
  'structural-1',
  'midi-1',
  'lufs-1',
  'silence-1',
  'tempo-1',
  'key-1',
  'rf-1',
];

/** The default set of `sas_measure` for a scene (rf-1 joins for a track). */
export const DEFAULT_SCENE_IDS: readonly MeasurementId[] = ['structural-1', 'midi-1', 'lufs-1', 'silence-1', 'tempo-1', 'key-1'];

export interface MeasureScopeRequest {
  projectId: string;
  /** The scene's DB id. */
  sceneId: string;
  /** The DB track id (null = the whole scene). */
  trackId: string | null;
  /** The track's LIVE engine id (the render's trackIds filter); null for a scene. */
  engineTrackId: string | null;
  ids: readonly MeasurementId[];
  /** false = never render; acoustic ids come from the cache only. Default true. */
  render?: boolean;
}

export interface MeasureScopeDeps {
  db: Database.Database;
  thresholds: Thresholds;
  /** The engine, fetched only when a render is needed. */
  engine(): Promise<HonestRenderEngine>;
  /** The device sample rate (renders run at it). */
  sampleRate(): Promise<number>;
  /** The scene's content hash as it is now (render-cache key), or null. */
  contentHash(sceneId: string, bpm: number, bars: number, timeSignature: string): Promise<string | null>;
  /** The alt-track one-per-group render filter for a whole-scene render. */
  altTrackOptions(sceneId: string): Promise<Pick<PerformanceDeckRenderOptions, 'trackIds'>>;
  analyzers?: AcousticAnalyzers;
}

/** What the render did, for the reply (no file contents). */
export type RenderReport =
  | {
      ok: true;
      recipe: typeof EVAL_MIX_HONEST_RECIPE;
      outputPath: string;
      preTrimPeakDb: number;
      appliedTrimDb: number;
      durationSeconds: number;
      warnings: string[];
    }
  | { ok: false; status: 'unsupported' | 'error'; reason: string; errorCode?: string; retryable?: boolean };

export interface MeasureScopeResult {
  measurements: Measurement[];
  /** null when no render was needed (or `render: false`). */
  render: RenderReport | null;
}

interface SceneGeometryRow {
  length_bars: number;
  time_signature: string | null;
}

function subjectFor(req: MeasureScopeRequest, kind: MeasurementSubject['kind'], recipe: string | null): MeasurementSubject {
  return { kind, sha256: '', contentHash: null, recipe, grid: null, sceneId: req.sceneId, trackId: req.trackId };
}

function toReport(outcome: HonestRenderOutcome): RenderReport {
  if (!outcome.ok) return outcome;
  return {
    ok: true,
    recipe: outcome.recipe,
    outputPath: outcome.outputPath,
    preTrimPeakDb: outcome.preTrimPeakDb,
    appliedTrimDb: outcome.appliedTrimDb,
    durationSeconds: outcome.durationSeconds,
    warnings: outcome.warnings,
  };
}

/** Persist a DB-read measurement (the record the goal runner reads back); best-effort. */
function record(db: Database.Database, projectId: string, measurement: Measurement): Measurement {
  if (measurement.status !== 'error' && measurement.subject.sha256 !== '') {
    try {
      saveMeasurement(db, projectId, measurement);
    } catch (err) {
      console.warn('[measurements] could not record a measurement:', err);
    }
  }
  return measurement;
}

/** Measure one scope. Never throws: every failure is a non-`ok` measurement. */
export async function measureScope(req: MeasureScopeRequest, deps: MeasureScopeDeps): Promise<MeasureScopeResult> {
  const ids = M0_MEASURABLE_IDS.filter((id) => req.ids.includes(id));
  const out: Measurement[] = [];
  let render: RenderReport | null = null;

  if (ids.includes('structural-1')) {
    out.push(record(deps.db, req.projectId, measureStructural(deps.db, { projectId: req.projectId, sceneId: req.sceneId, trackId: req.trackId })));
  }
  if (ids.includes('midi-1')) {
    out.push(
      req.trackId === null
        ? record(deps.db, req.projectId, measureMidi(deps.db, { projectId: req.projectId, sceneId: req.sceneId }))
        : failedMeasurement('midi-1', subjectFor(req, 'track', null), { tool: 'sas-app', command: 'midi-checkers' }, {}, 'unsupported', 'midi-1 measures a whole scene; ask for it without a track')
    );
  }

  const acoustic = RENDER_MEASUREMENT_IDS.filter((id) => ids.includes(id));
  if (acoustic.length > 0) {
    const scene = deps.db
      .prepare(`SELECT length_bars, time_signature FROM loop_sections WHERE id = ? AND project_id = ?`)
      .get(req.sceneId, req.projectId) as SceneGeometryRow | undefined;
    const project = deps.db.prepare(`SELECT tempo FROM projects WHERE id = ?`).get(req.projectId) as { tempo: number | null } | undefined;
    const bpm = project?.tempo ?? null;
    const timeSignature = scene?.time_signature || DEFAULT_TIME_SIGNATURE;
    const subjectKind = 'render' as const;

    if (!scene || bpm === null) {
      const reason = !scene ? `scene ${req.sceneId} is not a scene of this project` : 'the project has no tempo';
      for (const id of acoustic) {
        out.push(failedMeasurement(id, subjectFor(req, subjectKind, EVAL_MIX_HONEST_RECIPE), { tool: 'sas-audio-tool', command: id }, {}, 'error', reason));
      }
    } else {
      let contentHash: string | null = null;
      try {
        contentHash = await deps.contentHash(req.sceneId, bpm, scene.length_bars, timeSignature);
      } catch {
        contentHash = null;
      }
      if (req.render === false) {
        const cached = latestMeasurements(deps.db, req.projectId, {
          sceneId: req.sceneId,
          trackId: req.trackId,
          ids: acoustic,
          ...(contentHash ? { contentHash } : {}),
        });
        for (const id of acoustic) {
          const hit = cached.find((m) => m.id === id);
          out.push(
            hit ??
              failedMeasurement(
                id,
                subjectFor(req, subjectKind, EVAL_MIX_HONEST_RECIPE),
                { tool: 'sas-audio-tool', command: id },
                {},
                'unsupported',
                'no cached measurement of this scope as it is now, and rendering was not allowed (render: false)'
              )
          );
        }
      } else {
        let outcome: HonestRenderOutcome;
        try {
          const engine = await deps.engine();
          const sampleRate = await deps.sampleRate();
          const trackIds = req.engineTrackId ? [req.engineTrackId] : (await deps.altTrackOptions(req.sceneId)).trackIds;
          outcome = await renderHonestMix(engine, {
            sceneId: req.sceneId,
            geometry: { bpm, bars: scene.length_bars, timeSignature, sampleRate },
            ...(trackIds ? { trackIds } : {}),
          });
        } catch (err) {
          outcome = { ok: false, status: 'error', reason: `engine unreachable: ${err instanceof Error ? err.message : String(err)}` };
        }
        render = toReport(outcome);
        if (outcome.ok) {
          out.push(
            ...(await measureHonestRender(outcome, {
              projectId: req.projectId,
              sceneId: req.sceneId,
              trackId: req.trackId,
              contentHash,
              grid: { bpm, bars: scene.length_bars, timeSignature },
              ids: acoustic,
              thresholds: deps.thresholds,
              db: deps.db,
              ...(deps.analyzers ? { analyzers: deps.analyzers } : {}),
            }))
          );
        } else {
          for (const id of acoustic) {
            out.push(
              failedMeasurement(id, subjectFor(req, subjectKind, EVAL_MIX_HONEST_RECIPE), { tool: 'sas-audio-engine', command: 'scene.renderOnly' }, {}, outcome.status, outcome.reason)
            );
          }
        }
      }
    }
  }

  if (ids.includes('rf-1')) {
    out.push(
      req.trackId === null
        ? failedMeasurement('rf-1', subjectFor(req, 'stem', null), { tool: 'sas-audio-tool', command: 'rhythm' }, {}, 'unsupported', 'rf-1 measures one stem; ask for it with a track')
        : await measureTrackRhythm({
            db: deps.db,
            projectId: req.projectId,
            sceneId: req.sceneId,
            trackId: req.trackId,
            ...(deps.analyzers ? { analyzers: deps.analyzers } : {}),
          })
    );
  }
  if (req.ids.includes('kp-2')) {
    out.push(
      failedMeasurement('kp-2', subjectFor(req, 'stem', null), { tool: 'sas-audio-tool', command: 'kick-profile' }, {}, 'unsupported', 'kp-2 (kick profile) is not wired into measurements in M0')
    );
  }
  return { measurements: out, render };
}
