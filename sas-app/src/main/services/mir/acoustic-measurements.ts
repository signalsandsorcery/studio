/**
 * S-389: the M0 acoustic measurements — lufs-1, silence-1, tempo-1, key-1 of an honest eval render
 * (`eval/mix-honest-v1`), and rf-1 of a track's honest stem (`eval/stems-honest-v1`).
 *
 * Composition, not duplication: every analysis is the existing `sas-audio-tool` wrapper in
 * audio-feature-service.ts (`loudness`, `analyze`, `detect-key`, `rhythm`), called through one seam.
 * The render was trimmed by `appliedTrimDb` (a pure gain, <= 0), so every level read from the file is
 * un-trimmed by subtracting it; the engine's own TRUE pre-trim float peak is the clipping reading.
 *
 * Caching: the subject of a render measurement is the sha256 of the WAV bytes, so the same file is
 * never analysed twice for the same params (the `measurements` table, when it exists). Renders of
 * nondeterministic plugins differ byte-wise; each is its own subject (README appendix B: tolerance
 * metrics, never hashes, for equality of sound).
 *
 * No thresholds here: the only one consulted (silence, to skip tempo/key of a silent render) comes
 * from thresholds-v1.json.
 */

import * as fs from 'fs';
import type Database from 'better-sqlite3';
import { RHYTHM_FEATURE_VERSION, isRhythmFeatures } from '@signalsandsorcery/arranger-contract';

import {
  EVAL_STEMS_HONEST_RECIPE,
  type Measurement,
  type MeasurementGrid,
  type MeasurementId,
  type MeasurementProducer,
  type MeasurementSubject,
  type MeasurementValues,
} from '../../../shared/types/measurement.types';
import { DEFAULT_TIME_SIGNATURE, tryParseTimeSignature } from '../../../shared/utils/time-signature';
import {
  analyzeRhythm,
  detectKey,
  extractAudioFeatures,
  measureLoudnessDetailed,
  type AudioFeatureResult,
  type KeyEstimateResult,
  type LoudnessDetailResult,
  type RhythmAnalysisGrid,
  type RhythmAnalysisResult,
} from '../audio-feature-service';
import { buildMeasurement, failedMeasurement, paramsHashOf, sha256OfFile } from './measurement-envelope';
import { getMeasurement, saveMeasurement } from './measurement-store';
import { EVAL_STEMS_HONEST_RECIPE_TAG, type HonestRenderSuccess } from './eval-render';
import { numericThreshold, type Thresholds } from './thresholds';

/** The analyses, as one seam (tests replace it; production uses the sas-audio-tool wrappers). */
export interface AcousticAnalyzers {
  loudness(path: string): Promise<LoudnessDetailResult>;
  tempo(path: string): Promise<AudioFeatureResult>;
  key(path: string): Promise<KeyEstimateResult>;
  rhythm(path: string, grid: RhythmAnalysisGrid): Promise<RhythmAnalysisResult>;
}

export function defaultAnalyzers(): AcousticAnalyzers {
  return {
    loudness: (p: string): Promise<LoudnessDetailResult> => measureLoudnessDetailed(p),
    tempo: (p: string): Promise<AudioFeatureResult> => extractAudioFeatures(p),
    key: (p: string): Promise<KeyEstimateResult> => detectKey(p),
    rhythm: (p: string, g: RhythmAnalysisGrid): Promise<RhythmAnalysisResult> => analyzeRhythm(p, g),
  };
}

/** The ids `measureHonestRender` produces. */
export const RENDER_MEASUREMENT_IDS: readonly MeasurementId[] = ['lufs-1', 'silence-1', 'tempo-1', 'key-1'];

export interface RenderMeasurementContext {
  projectId: string;
  sceneId: string;
  trackId: string | null;
  contentHash: string | null;
  grid: MeasurementGrid;
  /** Which of RENDER_MEASUREMENT_IDS to produce. */
  ids: readonly MeasurementId[];
  thresholds: Thresholds;
  /** The measurements table's DB; null = no caching. */
  db: Database.Database | null;
  analyzers?: AcousticAnalyzers;
}

const AUDIO_TOOL = 'sas-audio-tool' as const;

function producer(tool: MeasurementProducer['tool'], command: string): MeasurementProducer {
  return { tool, command };
}

/** A level read from the trimmed file, un-trimmed (the trim is a pure gain of `appliedTrimDb` dB). */
function untrim(value: number | null, appliedTrimDb: number): number | null {
  return value === null ? null : value - appliedTrimDb;
}

/** key-1 confidence: the template correlation in [-1, 1], clamped to the envelope's [0, 1]. */
function clampConfidence(correlation: number): number {
  return Math.min(1, Math.max(0, correlation));
}

/**
 * Measure an honest render. One measurement per requested id, in RENDER_MEASUREMENT_IDS order;
 * never throws (a producer failure is an `error` measurement).
 */
export async function measureHonestRender(render: HonestRenderSuccess, ctx: RenderMeasurementContext): Promise<Measurement[]> {
  const analyzers = ctx.analyzers ?? defaultAnalyzers();
  const wanted = RENDER_MEASUREMENT_IDS.filter((id) => ctx.ids.includes(id));
  if (wanted.length === 0) return [];

  let sha256 = '';
  try {
    sha256 = await sha256OfFile(render.outputPath);
  } catch (err) {
    const subject = renderSubject(ctx, '', render.recipe);
    const reason = `could not read the render: ${err instanceof Error ? err.message : String(err)}`;
    return wanted.map((id) => failedMeasurement(id, subject, producer(AUDIO_TOOL, id), {}, 'error', reason));
  }
  const subject = renderSubject(ctx, sha256, render.recipe);
  const trim = render.appliedTrimDb;

  const paramsFor: Record<string, MeasurementValues> = {
    'lufs-1': { recipe: render.recipe, subcommand: 'loudness', appliedTrimDb: trim },
    'silence-1': { recipe: render.recipe, subcommand: 'loudness', peakSource: 'engine-pre-trim-peak', appliedTrimDb: trim },
    'tempo-1': { recipe: render.recipe, subcommand: 'analyze' },
    'key-1': { recipe: render.recipe, subcommand: 'detect-key' },
  };

  const cachedById = new Map<MeasurementId, Measurement>();
  for (const id of wanted) {
    // Same bytes, same params: the cached reading, re-addressed to THIS subject (a duplicated scene can
    // render byte-identical audio; the verifier matches evidence to its scope by subject).
    const hit = cached(ctx, sha256, id, paramsFor[id]);
    if (hit) cachedById.set(id, { ...hit, subject });
  }

  const silenceCeiling = numericThreshold(ctx.thresholds, 'silence.max_peak_db');
  const silent = silenceCeiling !== null && render.preTrimPeakDb <= silenceCeiling;

  const needLoudness = (['lufs-1', 'silence-1'] as MeasurementId[]).some((id) => wanted.includes(id) && !cachedById.has(id));
  const loudness = needLoudness ? await analyzers.loudness(render.outputPath) : null;
  const loudnessDetail = loudness?.success ? loudness.measurement ?? null : null;
  const untrimmedLufs = loudnessDetail ? untrim(loudnessDetail.lufs, trim) : null;

  const out: Measurement[] = [];
  for (const id of wanted) {
    const hit = cachedById.get(id);
    if (hit) {
      out.push(hit);
      continue;
    }
    const params = paramsFor[id];
    let measurement: Measurement;
    if (id === 'lufs-1') {
      if (!loudnessDetail) {
        measurement = failedMeasurement(id, subject, producer(AUDIO_TOOL, 'loudness'), params, 'error', loudness?.error ?? 'loudness failed');
      } else {
        const values: MeasurementValues = {
          integratedLufs: untrimmedLufs,
          samplePeakDb: untrim(loudnessDetail.peakDb, trim),
          truePeakDbtp: untrim(loudnessDetail.truePeakDbtp, trim),
          lra: loudnessDetail.lra,
          preTrimPeakDb: render.preTrimPeakDb,
          appliedTrimDb: trim,
        };
        measurement = buildMeasurement({
          id,
          subject,
          producedBy: producer(AUDIO_TOOL, 'loudness'),
          params,
          status: untrimmedLufs === null ? 'insufficient_signal' : 'ok',
          values,
          ...(untrimmedLufs === null ? { reason: 'integrated loudness is below the gate (silent render)' } : {}),
        });
      }
    } else if (id === 'silence-1') {
      measurement = buildMeasurement({
        id,
        subject,
        producedBy: producer('sas-audio-engine', 'scene.renderOnly'),
        params,
        status: 'ok',
        values: { peakDb: render.preTrimPeakDb, integratedLufs: untrimmedLufs, durationSeconds: render.durationSeconds },
      });
    } else if (silent) {
      measurement = buildMeasurement({
        id,
        subject,
        producedBy: producer(AUDIO_TOOL, id === 'tempo-1' ? 'analyze' : 'detect-key'),
        params,
        status: 'insufficient_signal',
        values: null,
        reason: 'the render is silent (thresholds-v1 silence.max_peak_db)',
      });
    } else if (id === 'tempo-1') {
      const result = await analyzers.tempo(render.outputPath);
      measurement =
        result.success && result.features
          ? buildMeasurement({
              id,
              subject,
              producedBy: producer(AUDIO_TOOL, 'analyze'),
              params,
              status: 'ok',
              values: { bpm: result.features.bpm, durationSeconds: result.features.durationSeconds },
            })
          : failedMeasurement(id, subject, producer(AUDIO_TOOL, 'analyze'), params, 'error', result.error ?? 'tempo analysis failed');
    } else {
      const result = await analyzers.key(render.outputPath);
      measurement =
        result.success && result.estimate
          ? buildMeasurement({
              id,
              subject,
              producedBy: producer(AUDIO_TOOL, 'detect-key'),
              params,
              status: 'ok',
              values: {
                key: { tonic: result.estimate.key, mode: result.estimate.mode },
                tonic: result.estimate.key,
                mode: result.estimate.mode,
                label: result.estimate.keyLabel,
                correlation: result.estimate.confidence,
              },
              confidence: clampConfidence(result.estimate.confidence),
            })
          : failedMeasurement(id, subject, producer(AUDIO_TOOL, 'detect-key'), params, 'error', result.error ?? 'key detection failed');
    }
    remember(ctx, measurement);
    out.push(measurement);
  }
  return out;
}

function renderSubject(ctx: RenderMeasurementContext, sha256: string, recipe: string): MeasurementSubject {
  return {
    kind: 'render',
    sha256,
    contentHash: ctx.contentHash,
    recipe,
    grid: ctx.grid,
    sceneId: ctx.sceneId,
    trackId: ctx.trackId,
  };
}

function cached(
  ctx: { db: Database.Database | null; projectId: string },
  sha256: string,
  id: MeasurementId,
  params: MeasurementValues
): Measurement | null {
  if (!ctx.db || sha256 === '') return null;
  try {
    const hit = getMeasurement(ctx.db, ctx.projectId, sha256, id, paramsHashOf(params));
    return hit && hit.status !== 'error' ? hit : null;
  } catch {
    return null;
  }
}

function remember(ctx: { db: Database.Database | null; projectId: string }, measurement: Measurement): void {
  if (!ctx.db || measurement.status === 'error' || measurement.subject.sha256 === '') return;
  try {
    saveMeasurement(ctx.db, ctx.projectId, measurement);
  } catch (err) {
    console.warn('[measurements] could not cache a measurement:', err);
  }
}

// ---------------------------------------------------------------------------
// rf-1 — rhythm features of one track's honest stem
// ---------------------------------------------------------------------------

interface StemRow {
  id: string;
  file_path: string;
  file_sha256: string | null;
  content_hash: string;
  bars: number;
  bpm: number;
  time_signature: string | null;
  rhythm_json: string | null;
  rhythm_v: string | null;
}

export interface StemRhythmContext {
  db: Database.Database;
  projectId: string;
  sceneId: string;
  trackId: string;
  analyzers?: AcousticAnalyzers;
}

/** The newest fresh `eval/stems-honest-v1` stem of one track, or null. */
function freshHonestStem(db: Database.Database, projectId: string, sceneId: string, trackId: string): StemRow | null {
  try {
    const row = db
      .prepare(
        `SELECT id, file_path, file_sha256, content_hash, bars, bpm, time_signature, rhythm_json, rhythm_v
         FROM layer_stems
         WHERE project_id = ? AND scene_id = ? AND track_id = ? AND render_recipe = ? AND is_stale = 0
         ORDER BY updated_at DESC, rowid DESC LIMIT 1`
      )
      .get(projectId, sceneId, trackId, EVAL_STEMS_HONEST_RECIPE_TAG) as StemRow | undefined;
    return row ?? null;
  } catch {
    return null; // no stem cache table / pre-087 columns
  }
}

/**
 * rf-1 of a track: the rhythm features the arranger push already cached on its honest stem
 * (`layer_stems.rhythm_json`, migration 084), else a fresh `sas-audio-tool rhythm` of that stem. No
 * stem → `unsupported` (rendering stems is the arranger prep's job; M0 adds no stem path).
 */
export async function measureTrackRhythm(ctx: StemRhythmContext): Promise<Measurement> {
  const analyzers = ctx.analyzers ?? defaultAnalyzers();
  const rhythmProducer = producer(AUDIO_TOOL, 'rhythm');
  const stem = freshHonestStem(ctx.db, ctx.projectId, ctx.sceneId, ctx.trackId);
  const emptySubject: MeasurementSubject = {
    kind: 'stem',
    sha256: '',
    contentHash: null,
    recipe: EVAL_STEMS_HONEST_RECIPE,
    grid: null,
    sceneId: ctx.sceneId,
    trackId: ctx.trackId,
  };
  if (!stem) {
    return failedMeasurement(
      'rf-1',
      emptySubject,
      rhythmProducer,
      {},
      'unsupported',
      'no fresh eval/stems-honest-v1 stem for this track (the arranger prep renders them)'
    );
  }
  const timeSignature = stem.time_signature || DEFAULT_TIME_SIGNATURE;
  const grid: MeasurementGrid = { bpm: stem.bpm, bars: stem.bars, timeSignature };
  const meter = tryParseTimeSignature(timeSignature);
  const qnPerBar = meter ? meter.quarterNotesPerBar : null;
  const params: MeasurementValues = { subcommand: 'rhythm', bpm: stem.bpm, bars: stem.bars, qnPerBar };
  let sha256 = stem.file_sha256 ?? '';
  if (sha256 === '') {
    try {
      sha256 = await sha256OfFile(stem.file_path);
    } catch {
      sha256 = '';
    }
  }
  const subject: MeasurementSubject = { ...emptySubject, sha256, contentHash: stem.content_hash, grid };
  if (qnPerBar === null || !Number.isInteger(qnPerBar)) {
    return failedMeasurement('rf-1', subject, rhythmProducer, params, 'unsupported', `rf-1 needs whole quarter notes per bar (meter ${timeSignature})`);
  }
  if (stem.rhythm_json && stem.rhythm_v === RHYTHM_FEATURE_VERSION && stem.file_sha256) {
    try {
      const parsed: unknown = JSON.parse(stem.rhythm_json);
      if (isRhythmFeatures(parsed)) {
        return buildMeasurement({ id: 'rf-1', subject, producedBy: rhythmProducer, params, status: 'ok', values: { ...parsed } });
      }
    } catch {
      // fall through to a fresh analysis
    }
  }
  const hit = cached(ctx, sha256, 'rf-1', params);
  if (hit) return hit;
  if (!fs.existsSync(stem.file_path)) {
    return failedMeasurement('rf-1', subject, rhythmProducer, params, 'error', 'the stem file is missing on disk');
  }
  const result = await analyzers.rhythm(stem.file_path, { bpm: stem.bpm, qnPerBar, bars: stem.bars });
  const measurement =
    result.success && result.features
      ? buildMeasurement({ id: 'rf-1', subject, producedBy: rhythmProducer, params, status: 'ok', values: { ...result.features } })
      : failedMeasurement(
          'rf-1',
          subject,
          rhythmProducer,
          params,
          result.unsupported ? 'unsupported' : 'error',
          result.error ?? 'rhythm analysis failed'
        );
  remember(ctx, measurement);
  return measurement;
}
