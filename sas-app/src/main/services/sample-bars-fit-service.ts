/**
 * Sample Bars-Fit Service
 *
 * Per-scene bar lengths {2, 4, 8} mean the loops plugin can no longer assume
 * "every sample is 4 bars". A sample loaded into a 2-bar scene must be
 * chopped to 2 bars; a sample loaded into an 8-bar scene must be looped /
 * stitched up to 8 bars (the deck loops the clip; if the clip is shorter
 * than the deck's loopBars, you hear silence in the back half of every
 * cycle).
 *
 * This module is the user-facing entry point for "fit this sample to the
 * active scene". It composes:
 *   1. Time-stretch (`time-stretch-service`) — match scene BPM.
 *   2. Trailing-silence whole-bar snap (`computeSilenceSnap`) — if the loop
 *      carries a silent tail (the endAllowance reverb tail baked into a
 *      rendered/exported loop), trim it back to a whole-bar boundary FIRST so
 *      the stitch repeats on-grid instead of every 2.3125 bars.
 *   3. Bar-fit:
 *        - Clip exactly `targetBars` after stretch+snap → passthrough.
 *        - Clip > targetBars → CHOP to exactly `targetBars` (truncate).
 *        - Clip < targetBars → LOOP-STITCH to exactly `targetBars`
 *          (concatenate copies with a short equal-power crossfade at the
 *          seam so the loop point doesn't click).
 *
 * The fitted sample is ingested as a new library row with deterministic
 * filename (`<base>_fit_v2_${bars}b_${bpm}bpm.wav`) for cache reuse — an
 * 8-bar fit of "kick_loop.wav" is computed once.
 *
 * The low-level WAV surgery (parse/decode/encode/chop + the silence snap) lives
 * in `./wav-loop-trim`, shared with sample ingestion. Only the loop-stitch /
 * crossfade logic is owned here.
 *
 * WAV format constraints (kept tight on purpose):
 *   - PCM (uncompressed). Any other format → return original sample +
 *     console.warn (engine still plays it; loop boundary may be wrong).
 *   - 16- or 24-bit depth. 32-bit float is rare for samples but supported.
 *   - Mono or stereo. Surround layouts not supported.
 */
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { v4 as uuidv4 } from 'uuid';

import { timeStretchAndIngest } from './time-stretch-service';
import {
  getSamplesDirectory,
  getSamplesCategoryDirectory,
  computeMD5,
} from './sample-ingestion-service';
import { isCoreProjectOpen } from './core-project-state';
import { assertLibraryIngestAllowed, currentFitScratch, fitLibraryReadsAllowed, keepInScratch } from './sample-fit-scratch';
import {
  getSampleLibraryService,
  type CreateSampleParams,
} from './sample-library-service';
import {
  parseWavHeader,
  probeWavDurationSec,
  buildWavBuffer,
  chopWavToDuration,
  chopWavRange,
  measureContentLength,
  decodeSamples,
  encodeSamples,
  computeSilenceSnap,
  DURATION_EQUALITY_TOLERANCE_SEC,
} from './wav-loop-trim';
import { parseFolderBpm as parseFolderBpmLabel, parseLabeledBpm } from './loop-bpm-label';
import {
  decideLoopTempo,
  planLoopLength,
  musicalLengthSec,
  type LoopLengthPlan,
  type TempoDecision,
} from './loop-length-plan';
import type { DbSample } from '../../shared/types/sample-library.types';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

export interface FitToBarsResult {
  success: boolean;
  sample?: DbSample;
  error?: string;
  /** Diagnostic — which path was taken. */
  operation?: 'passthrough' | 'chop' | 'loop-stitch' | 'stretch+passthrough' | 'stretch+chop' | 'stretch+loop-stitch';
  /**
   * The loop's MUSICAL length in bars before it was tiled / chopped to the scene
   * — e.g. 4 for a 3.25-bar import padded with 0.75 bar of silence. ∈ {1, 2, 4,
   * 8, 16} on the content-driven paths; the framed path adds ¼ and ½ (sub-bar
   * loops tile with no silence). Present on the content-driven and framed paths.
   */
  loopBars?: number;
  /** The tempo decision behind a framed (user-import) fit. */
  tempo?: TempoDecision;
  /** How the file length was made musical (exact / pad / trim / chop). */
  lengthPlan?: LoopLengthPlan;
  /** Set when the sample was placed UNFITTED (tempo not confident) — surface it to the user. */
  warning?: string;
}

/** Raised-cosine fade at a trim/chop point so the loop wrap does not click. */
const TRIM_FADE_SEC = 0.005;

/**
 * Allowed bar lengths — must match Migration 061's
 * `length_bars IN (2, 4, 8, 16)` constraint.
 */
const ALLOWED_BARS: ReadonlySet<number> = new Set([2, 4, 8, 16]);

function buildFitFilename(originalFilename: string, bars: number, bpm: number): string {
  const ext = path.extname(originalFilename);
  const baseName = path.basename(originalFilename, ext);
  // `_fit_v5_` token: bump this whenever the produced fit BYTES change, so
  // stale cached fits are recomputed (findExistingFit keys on filename). v2
  // added the trailing-silence whole-bar snap; v3 switched to the
  // content-length-driven stretch + deterministic whole-bar trim; v4 adds the
  // library-loop fast path (trust folder BPM → chop to 4 bars) AND the
  // exact-period butt-join tiling (dropped the drifting 25ms crossfade); v5
  // silence-pads arbitrary lengths; v6 frames user imports from FILE frame 0
  // (pad/trim/chop, D-006) and re-emits WAVE_FORMAT_EXTENSIBLE sources as
  // readable PCM (pre-v6 chops of 0xFFFE files were unplayable).
  return `${baseName}_fit_v6_${bars}b_${Math.round(bpm)}bpm${ext}`;
}

function findExistingFit(_filename: string, _bars: number, _bpm: number): DbSample | null {
  // S-871 P3a: a fit of a project import never reads the library's cache of earlier fits.
  if (!fitLibraryReadsAllowed()) return null;
  // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
  throw new LegacyDatabaseRetiredError('sample-bars-fit-service: the music DB rows');
}

/** Diagnostic operation label from whether we stretched and the fit direction. */
function fitOperation(stretched: boolean, delta: number): FitToBarsResult['operation'] {
  if (stretched) return delta > 0 ? 'stretch+chop' : 'stretch+loop-stitch';
  return delta > 0 ? 'chop' : 'loop-stitch';
}

/**
 * Ingest a produced WAV (`sourcePath`) as a new fit library sample, deduping by
 * md5. Returns the existing row when the bytes already exist. Does NOT set
 * `operation` — the caller stamps that.
 */
async function ingestFitResult(
  sourcePath: string,
  workingSample: DbSample,
  targetBars: number,
  targetBpm: number,
  targetDurationSec: number,
): Promise<{ success: true; sample: DbSample } | { success: false; error: string }> {
  const md5Hash = await computeMD5(sourcePath);
  // S-871 P3a: a fit of a project import reads no library row (not even one with the same bytes).
  if (fitLibraryReadsAllowed()) {
    const existingByHash = getSampleLibraryService().getSampleByMd5Hash(md5Hash);
    if (existingByHash) {
      return { success: true, sample: existingByHash };
    }
  }

  const category = workingSample.category ?? 'other';
  // S-577 AMEND (D-452): a fit for a project of the new engine keeps its result in the caller's scratch directory,
  // never as a library row or a file in <userData>/samples (sample-fit-scratch.ts).
  const scratch = currentFitScratch();
  // Defense in depth: on a core project only a scratch scope may get here (never the library below).
  assertLibraryIngestAllowed(isCoreProjectOpen(), `the fitted copy of ${workingSample.filename}`);
  if (scratch) {
    const kept = await keepInScratch(scratch, sourcePath, {
      filename: buildFitFilename(workingSample.filename, targetBars, targetBpm),
      filePath: sourcePath,
      originalPath: workingSample.filePath,
      durationSeconds: targetDurationSec,
      durationBars: targetBars,
      bpm: targetBpm,
      keyTonic: workingSample.keyTonic ?? undefined,
      keyMode: workingSample.keyMode ?? undefined,
      category,
      md5Hash,
    });
    return { success: true, sample: kept };
  }
  const destDir = getSamplesCategoryDirectory(category);
  await fsp.mkdir(destDir, { recursive: true });
  const storageId = uuidv4();
  const storageFilename = `${storageId}.wav`;
  const destPath = path.join(destDir, storageFilename);
  await fsp.copyFile(sourcePath, destPath);

  const stats = await fsp.stat(destPath);
  const params: CreateSampleParams = {
    filename: buildFitFilename(workingSample.filename, targetBars, targetBpm),
    storageFilename,
    filePath: destPath,
    originalPath: workingSample.filePath,
    fileSizeBytes: stats.size,
    durationSeconds: targetDurationSec,
    durationBars: targetBars,
    bpm: targetBpm,
    keyTonic: workingSample.keyTonic ?? undefined,
    keyMode: workingSample.keyMode ?? undefined,
    category,
    md5Hash,
  };
  return { success: true, sample: getSampleLibraryService().createSample(params) };
}

/** Plausible whole-bar loop lengths a near-miss content span may snap to. */
const MUSICAL_BARS: readonly number[] = [1, 2, 4, 8, 16];

/** Snap a near-miss implied-bar count to a musical length within this tolerance (1/16 bar). */
const FIT_SNAP_TOLERANCE_BARS = 0.0625;

/**
 * Max distance (bars) between the measured content and the nearest whole-bar
 * count for the content-length stretch to apply. A clearly-fractional length
 * (e.g. a deliberate 2.3-bar phrase) sits outside this and is left to the legacy
 * path, which preserves it rather than forcing it onto whole bars. Quarter-bar:
 * absorbs tempo-detection + tail error on whole-bar loops without corrupting a
 * genuinely odd one.
 */
const CONTENT_FIT_CONFIDENCE_BARS = 0.25;

/** Legacy desktop engine time-stretch rate guard (mirrors cmd_time_stretch.cpp). */
const MIN_STRETCH_RATE = 0.5;
const MAX_STRETCH_RATE = 2.0;

/**
 * The distributed loop library is uniformly **4-bar loops** (each carries a
 * short decay tail; a handful of bad renders run longer). When we recognise a
 * library loop by its folder BPM we trust this convention instead of measuring
 * the audio: chop to exactly 4 bars at the folder tempo, stretch to the scene
 * tempo, tile. Surveyed 2026-06-20: 867/879 sit at 4.0–4.7 bars, 6 are ~7.6-bar
 * oddballs — all handled identically by chopping to 4. Revisit only if a future
 * pack ships a different loop length.
 */
const LIBRARY_LOOP_BARS = 4;

export interface ContentStretchPlan {
  /** Whole-bar count the measured content represents (post octave-fold). */
  impliedBars: number;
  /** Source tempo that lands the stretched content exactly on the target grid. */
  effectiveSourceBpm: number;
  /** `targetBpm / effectiveSourceBpm` — guaranteed within [0.5, 2.0]. */
  rate: number;
  /** True when octave-folding was applied to bring the rate in range. */
  octaveFolded: boolean;
}

/**
 * From a measured content span + the stored (possibly wrong/rounded) source BPM,
 * derive how many whole bars the content is and an EFFECTIVE source tempo that
 * makes the stretched content fill exactly `impliedBars` bars at the target —
 * independent of the stored BPM being wrong.
 *
 * `effectiveSourceBpm = impliedBars * 240 / contentSpanSec`. Feeding that as the
 * stretch source makes the post-stretch content span exactly `impliedBars` bars
 * at `targetBpm` (verified empirically: mean grid error 0.20 → 0.01 bars).
 *
 * Octave-folds (doubles/halves the bar count) to keep the rate inside the
 * engine's [0.5, 2.0] guard — which, as a useful side effect, tends to recover
 * the true tempo for half/double-time detection errors. Returns `null` when no
 * in-range plan exists (caller falls back to the legacy BPM-ratio path).
 *
 * Pure — no I/O. Exported for unit tests.
 */
export function planContentStretch(
  contentSpanSec: number,
  storedBpm: number,
  targetBpm: number,
): ContentStretchPlan | null {
  if (!(contentSpanSec > 0) || !(storedBpm > 0) || !(targetBpm > 0)) return null;

  const barSecStored = 240 / storedBpm;
  const rawBars = contentSpanSec / barSecStored;
  let impliedBars = Math.max(1, Math.round(rawBars));
  // Musical-set gate: snap a near-miss to {1,2,4,8,16} (absorbs measurement +
  // rounding noise near a power-of-two), but leave a genuinely odd-length loop
  // (e.g. a real 3- or 6-bar phrase) on its rounded value.
  for (const m of MUSICAL_BARS) {
    if (Math.abs(rawBars - m) <= FIT_SNAP_TOLERANCE_BARS) {
      impliedBars = m;
      break;
    }
  }

  // Confidence gate: only treat the content as whole-bar when it sits within a
  // quarter-bar of an integer count at the stored tempo. A clearly-fractional
  // length is a deliberate odd loop → fall back to legacy (preserve it).
  if (Math.abs(rawBars - impliedBars) > CONTENT_FIT_CONFIDENCE_BARS) return null;

  let octaveFolded = false;
  let bars = impliedBars;
  let eff = (bars * 240) / contentSpanSec;
  let rate = targetBpm / eff;
  let guard = 0;
  while (rate > MAX_STRETCH_RATE && guard < 8) {
    bars *= 2;
    eff = (bars * 240) / contentSpanSec;
    rate = targetBpm / eff;
    octaveFolded = true;
    guard++;
  }
  while (rate < MIN_STRETCH_RATE && bars % 2 === 0 && bars >= 2 && guard < 8) {
    bars /= 2;
    eff = (bars * 240) / contentSpanSec;
    rate = targetBpm / eff;
    octaveFolded = true;
    guard++;
  }
  if (rate < MIN_STRETCH_RATE || rate > MAX_STRETCH_RATE) return null;

  return { impliedBars: bars, effectiveSourceBpm: eff, rate, octaveFolded };
}

/**
 * Plan for an ARBITRARY-length loop: pad it with silence up to the next
 * musical length instead of tiling its raw (off-grid) period.
 *
 * A 3.25-bar import becomes a 4-bar loop with 0.75 bar of silence appended; a
 * 6-bar phrase becomes 8; anything up to 16 bars is supported. `contentSpanSec`
 * is the full AUDIBLE span (silence stripped at both ends, decay tails kept —
 * padding must never cut audio), measured at `sourceBpm`. A span already within
 * 1/16 bar above a musical length rounds DOWN to it (4.03 → 4, not 8). Returns
 * null when the loop is longer than 16 bars or the stretch rate is out of the
 * engine's range (caller falls back to legacy). Pure — exported for tests.
 */
export function planPaddedLoop(
  contentSpanSec: number,
  sourceBpm: number,
  targetBpm: number,
): ContentStretchPlan | null {
  if (!(contentSpanSec > 0) || !(sourceBpm > 0) || !(targetBpm > 0)) return null;
  const rawBars = contentSpanSec / (240 / sourceBpm);
  const padded = MUSICAL_BARS.find((m) => m >= rawBars - FIT_SNAP_TOLERANCE_BARS);
  if (padded == null) return null;
  const rate = targetBpm / sourceBpm;
  if (rate < MIN_STRETCH_RATE || rate > MAX_STRETCH_RATE) return null;
  return { impliedBars: padded, effectiveSourceBpm: sourceBpm, rate, octaveFolded: false };
}

/** Options for a bars-fit run. */
export interface FitOptions {
  /** Skip stretch/fit filename caches and recompute (md5 dedup still applies). */
  forceRecompute?: boolean;
}

/**
 * Top-level entry: fit a library sample to a scene's `(bars, bpm)`.
 *
 * Primary path is content-length-driven (robust to a wrong/rounded stored BPM):
 * measure the audible content span, derive an effective source tempo + whole-bar
 * count, stretch the content onto the target grid, then deterministically trim
 * to whole bars (removing leading + trailing silence) and chop / loop-stitch to
 * the scene's bar length. Falls back to the legacy BPM-ratio + trailing-silence-
 * snap path when the content can't be measured (non-PCM) or no in-range stretch
 * plan exists.
 */
export async function fitSampleToBars(
  originalSample: DbSample,
  targetBpm: number,
  targetBars: 2 | 4 | 8 | 16,
  options: FitOptions = {},
): Promise<FitToBarsResult> {
  if (!ALLOWED_BARS.has(targetBars)) {
    return { success: false, error: `targetBars must be one of {2, 4, 8, 16} — got ${targetBars}` };
  }
  if (targetBpm <= 0) {
    return { success: false, error: `targetBpm must be > 0 — got ${targetBpm}` };
  }

  // Always fit from the ROOT master, never a previously-stretched/fitted
  // derivative — otherwise changing a scene's tempo re-stretches an already-
  // stretched clip (120→105→110) and compounds artifacts.
  const sample = resolveRootSample(originalSample);

  // ── Library-loop fast path (primary for distributed loops) ────────────────
  // The library is uniformly 4-bar loops filed in /<bpm>/ folders. When we
  // recognise a library loop by its folder BPM, trust BOTH conventions instead
  // of analysing the audio: chop to a clean 4 bars at the folder tempo, stretch
  // to the scene tempo, tile. This is exact and sidesteps the fragile
  // content/groove-span measurement that mis-handled decay tails and the few
  // over-length oddball renders (e.g. a continuous ~7.6-bar drum loop the old
  // path tiled off-grid). A null/failed result falls through to the
  // content-analysis fallback below.
  const folderBpm = parseFolderBpm(sample.originalPath);
  if (folderBpm != null && targetBpm > 0) {
    const rate = targetBpm / folderBpm;
    if (rate >= MIN_STRETCH_RATE && rate <= MAX_STRETCH_RATE) {
      const libraryPlan: ContentStretchPlan = {
        impliedBars: LIBRARY_LOOP_BARS,
        effectiveSourceBpm: folderBpm,
        rate,
        octaveFolded: false,
      };
      try {
        const res = await contentDrivenFit(sample, targetBpm, targetBars, libraryPlan, options);
        if (res && res.success) return res;
        console.warn('[SampleBarsFit] library-loop fit unavailable — using content-analysis fallback');
      } catch (err) {
        console.warn('[SampleBarsFit] library-loop fit threw — using content-analysis fallback:', err);
      }
    }
  }

  // ── User imports: a CONFIDENT tempo, then bars counted from FILE frame 0 ──
  // (S-009 / D-006, D-007). Leading silence is part of the loop (a loop that
  // starts on a rest keeps its grid); a short loop is padded, one over by ≤ ⅛
  // of its musical length trimmed, a whole-but-odd one padded up, and anything
  // past 16 bars chopped to 16. See loop-length-plan.ts for the table.
  const fileSec = probeFileSec(sample);
  if (fileSec > 0) {
    // Trailing silence only (a render tail); the loop always starts at frame 0.
    const contentEndSec = (await measureContentLength(sample.filePath).catch(() => null))?.contentEndSec;
    const tempo = decideLoopTempo({
      originalPath: sample.originalPath,
      mirBpm: sample.bpm,
      fileSec,
      contentEndSec,
      targetBpm,
    });
    if (tempo.bpm == null) {
      const warning =
        `Couldn't confirm the tempo of ${sample.filename} (${tempo.reason}). ` +
        `Added unfitted — add "_<bpm>bpm" to the filename to fit it.`;
      console.warn(`[SampleBarsFit] ${warning}`);
      return { success: true, sample, operation: 'passthrough', tempo, warning };
    }
    const plan = planLoopLength(musicalLengthSec(fileSec, contentEndSec, tempo.bpm), tempo.bpm);
    if (plan) {
      try {
        const res = await framedLoopFit(sample, tempo, plan, targetBpm, targetBars, options);
        if (res.success) return res;
        console.warn('[SampleBarsFit] framed fit failed — using content-analysis fallback:', res.error);
      } catch (err) {
        console.warn('[SampleBarsFit] framed fit threw — using content-analysis fallback:', err);
      }
    }
  }

  // ── Fallback: content-length-driven (user imports with no folder BPM, or an
  //    extreme stretch the library path skipped) ─────────────────────────────
  // The loop's AUTHORITATIVE original tempo: folder-name label → stored `bpm`.
  // This drives the stretch RATIO. We deliberately do NOT infer the tempo from
  // audio content — a drum loop's groove span (first hit → last hit) is not its
  // musical bar length, so content analysis once fabricated "127.32 BPM" for a
  // loop the library files under /124/, under-stretching it ~3% off the grid.
  const authoritativeBpm = deriveAuthoritativeBpm(sample);

  // Content-length-driven path.
  try {
    const measurement = await measureContentLength(sample.filePath);
    // Use the GROOVE span (a quiet decay tail excluded) for the bar-count
    // decision so a "4 bars + half-bar decay" loop resolves to 4 whole bars and
    // tiles a fixed-bar scene on-grid instead of restarting every 4.5 bars.
    const span = measurement
      ? (measurement.grooveSpanSec > 0 ? measurement.grooveSpanSec : measurement.contentSpanSec)
      : 0;
    // Tempo used ONLY to estimate the whole-bar COUNT (+ confidence gate).
    // Prefer the authoritative tempo so a half/double-time `bpm` column doesn't
    // mis-count bars (a 140-BPM loop mislabeled 70 must still resolve to 4 bars,
    // not 2).
    const barCountBpm = authoritativeBpm ?? sample.bpm;
    let plan =
      measurement && barCountBpm != null && span > 0
        ? planContentStretch(span, barCountBpm, targetBpm)
        : null;
    // Override the content-derived stretch RATE with the authoritative tempo.
    // planContentStretch still supplies impliedBars (how many whole bars to
    // tile) and the confidence gate; only the ratio changes — from a fabricated
    // content estimate to the loop's true tempo, which is what lands it on-grid.
    if (plan && authoritativeBpm != null) {
      const rate = targetBpm / authoritativeBpm;
      if (rate >= MIN_STRETCH_RATE && rate <= MAX_STRETCH_RATE) {
        plan = { ...plan, effectiveSourceBpm: authoritativeBpm, rate, octaveFolded: false };
      }
    }
    // Every fitted loop must have a MUSICAL length (1/2/4/8/16 bars) so it
    // tiles a fixed-bar scene on-grid. A whole-but-odd count (3, 6, 12 bars) or
    // a clearly fractional one (3.25 bars — the confidence gate rejected it) is
    // padded with silence up to the next musical length instead of being
    // tiled at its raw period (which restarted the groove off the downbeat).
    if (plan && !MUSICAL_BARS.includes(plan.impliedBars)) plan = null;
    if (!plan && measurement && barCountBpm != null && measurement.contentSpanSec > 0) {
      plan = planPaddedLoop(measurement.contentSpanSec, barCountBpm, targetBpm);
      if (plan) {
        console.log(
          `[SampleBarsFit] arbitrary-length loop: ${(measurement.contentSpanSec / (240 / barCountBpm)).toFixed(2)} bars ` +
            `@${barCountBpm} → padded to ${plan.impliedBars} bars`,
        );
      }
    }
    if (measurement && plan) {
      const res = await contentDrivenFit(sample, targetBpm, targetBars, plan, options);
      if (res && res.success) return res;
      console.warn(
        '[SampleBarsFit] content-driven fit unavailable — using legacy BPM-ratio path',
      );
    }
  } catch (err) {
    console.warn('[SampleBarsFit] content-driven fit threw — using legacy path:', err);
  }

  // Legacy fallback — also prefer the authoritative tempo for its stretch.
  return legacyFitToBars(sample, targetBpm, targetBars, options, authoritativeBpm ?? undefined);
}

/**
 * Derive a loop's authoritative ORIGINAL tempo for the stretch source, so the
 * fitted loop locks to the scene grid.
 *
 * Priority: folder-name BPM (the distributed library's bpm-named directory) →
 * stored `bpm` column → null (caller keeps the content-analysis estimate as a
 * last resort). The folder label is preferred because it stays correct even
 * when the `bpm` column carries an exact half/double-time MIR error, and
 * because audio-content analysis of a drum groove is an unreliable tempo proxy
 * (the last hit lands before the bar boundary; decay tails inflate the span).
 *
 * Exported for unit tests.
 */
export function deriveAuthoritativeBpm(
  sample: Pick<DbSample, 'originalPath' | 'bpm'>,
): number | null {
  // Folder label → filename label (Splice-style `_150_` / `150BPM` tokens) →
  // stored column. See loop-bpm-label.ts for the conventions.
  const labeled = parseLabeledBpm(sample.originalPath);
  if (labeled != null) return labeled;
  if (sample.bpm != null && sample.bpm > 0) return sample.bpm;
  return null;
}

/**
 * Parse the immediate parent directory of a path as an integer BPM label, e.g.
 * `/Volumes/SAS Sample Library/124/loop.wav` → 124. Returns null when the parent
 * is not a bare integer in `[MIN_FOLDER_BPM, MAX_FOLDER_BPM]`, so a path like
 * `…/2024/take.wav` or `…/drums/kick.wav` is correctly ignored.
 *
 * Exported for unit tests.
 */
export function parseFolderBpm(originalPath: string | null | undefined): number | null {
  return parseFolderBpmLabel(originalPath);
}

/**
 * Follow `original_path` through derived `_stretched_`/`_fit_` library samples
 * back to the master (the row whose `original_path` points OUTSIDE the sample
 * library — the user's import). Guarantees a single stretch from the original.
 * Best-effort: any lookup failure returns the sample unchanged.
 */
function resolveRootSample(sample: DbSample): DbSample {
  // S-871 P3a: a project import is its own master (it is no library row; the library is not walked).
  if (!fitLibraryReadsAllowed()) return sample;
  try {
    const svc = getSampleLibraryService();
    if (typeof svc.getSampleByFilePath !== 'function') return sample;
    const libDir = getSamplesDirectory();
    let cur = sample;
    const seen = new Set<string>([cur.id]);
    while (cur.originalPath && libDir && cur.originalPath.startsWith(libDir)) {
      const parent = svc.getSampleByFilePath(cur.originalPath);
      if (!parent || seen.has(parent.id)) break;
      seen.add(parent.id);
      cur = parent;
    }
    return cur;
  } catch (err) {
    console.warn('[SampleBarsFit] resolveRootSample failed (using sample as-is):', err);
    return sample;
  }
}

/** Exact WAV duration from the header (frames / rate); falls back to the stored MIR duration. */
function probeFileSec(sample: DbSample): number {
  try {
    const sec = probeWavDurationSec(sample.filePath);
    if (sec != null && Number.isFinite(sec) && sec > 0) return sec;
  } catch {
    // not a readable WAV — fall through
  }
  return sample.durationSeconds ?? 0;
}

/**
 * Framed fit (user imports): stretch the WHOLE original to the target tempo
 * when it differs (never at rate 1.0), then window [0, loopBars) from FILE
 * frame 0 — silence-padding a short loop, trimming a slightly long one with a
 * short fade — and tile/chop that clean musical cycle to the scene.
 *
 * Frame-0 alignment of a STRETCHED file depends on sas-audio-tool's stretch
 * being latency-compensated (Signalsmith `exact()`, S-011 — older binaries
 * wrote it ~120 ms late, hence the `_stretched_v3_` cache token); the
 * unstretched path is bit-exact. `exact` plans are windowed without a fade;
 * `trim` / `chop` get a 5 ms raised-cosine fade ending at the cut. A ¼ / ½-bar
 * cycle tiles the scene with no silence (D-007 "Repeat it to fill").
 */
async function framedLoopFit(
  original: DbSample,
  tempo: TempoDecision,
  plan: LoopLengthPlan,
  targetBpm: number,
  targetBars: 2 | 4 | 8 | 16,
  options: FitOptions,
): Promise<FitToBarsResult> {
  const sourceBpm = tempo.bpm as number;
  const targetDurationSec = (targetBars * 240) / targetBpm;
  const loopSec = (plan.loopBars * 240) / targetBpm;

  let working = original;
  let stretched = false;
  if (Math.abs(sourceBpm - targetBpm) >= 1e-6) {
    const sr = await timeStretchAndIngest(original, targetBpm, {
      sourceBpmOverride: sourceBpm,
      forceRecompute: options.forceRecompute,
    });
    if (!sr.success || !sr.sample) {
      return { success: false, error: `Time-stretch failed: ${sr.error ?? 'unknown'}` };
    }
    working = sr.sample;
    stretched = true;
  }

  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sas-fit-frame-'));
  try {
    const cycle = path.join(dir, `cycle_${uuidv4()}.wav`);
    const cut = plan.action === 'trim' || plan.action === 'chop';
    await chopWavRange(working.filePath, cycle, 0, loopSec, {
      padToEnd: true,
      fadeOutSec: cut ? TRIM_FADE_SEC : undefined,
    });
    console.log(
      `[SampleBarsFit] framed: ${plan.rawBars.toFixed(3)} bars @${sourceBpm} (${tempo.source}/${tempo.confidence}) ` +
        `→ ${plan.action} to ${plan.loopBars} bars${stretched ? ` (stretched → ${targetBpm})` : ''}`,
    );
    const fitted = await emitFit(cycle, loopSec, working, targetBars, targetBpm, targetDurationSec, stretched, true, options);
    return fitted.success ? { ...fitted, loopBars: plan.loopBars, tempo, lengthPlan: plan } : fitted;
  } finally {
    await cleanupTempDir(dir);
  }
}

/**
 * Content-length-driven fit. Stretches the original by an effective source tempo
 * so the content lands on the target grid, then trims to exactly `impliedBars`
 * whole bars (cutting leading + trailing silence) before the shared chop /
 * loop-stitch. Returns `null` to signal "fall back to legacy".
 */
async function contentDrivenFit(
  original: DbSample,
  targetBpm: number,
  targetBars: 2 | 4 | 8 | 16,
  plan: ContentStretchPlan,
  options: FitOptions,
): Promise<FitToBarsResult | null> {
  const targetDurationSec = targetBars * 4 * (60 / targetBpm);
  const barSec = 4 * (60 / targetBpm);
  const targetContentSec = plan.impliedBars * barSec;

  // 1. Stretch the whole original to the target at the effective source tempo
  //    (skip when the effective source already equals the target).
  let workingSample = original;
  let stretched = false;
  if (Math.abs(plan.effectiveSourceBpm - targetBpm) >= 1e-6) {
    const sr = await timeStretchAndIngest(original, targetBpm, {
      sourceBpmOverride: plan.effectiveSourceBpm,
      forceRecompute: options.forceRecompute,
    });
    if (!sr.success || !sr.sample) {
      console.warn('[SampleBarsFit] content-driven stretch failed:', sr.error);
      return null;
    }
    workingSample = sr.sample;
    stretched = true;
  }

  // 2. Deterministic whole-bar trim. Re-measure the (stretched) clip's content
  //    start and cut [start, start + impliedBars*barSec] so the content fills
  //    exactly impliedBars bars at the target with no leading/trailing silence.
  const post = await measureContentLength(workingSample.filePath);
  const startSec = post ? post.contentStartSec : 0;
  const trimDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sas-fit-trim-'));
  try {
    const trimmed = path.join(trimDir, `trim_${uuidv4()}.wav`);
    // `padToEnd`: content shorter than the whole-bar window (a padded
    // arbitrary-length loop, or a 3.98-bar "whole" loop) is silence-filled to
    // EXACTLY impliedBars bars, so the tiling period is the bar grid and never
    // the raw content length.
    await chopWavRange(workingSample.filePath, trimmed, startSec, startSec + targetContentSec, {
      padToEnd: true,
    });
    if (post && post.contentEndSec - startSec < targetContentSec - DURATION_EQUALITY_TOLERANCE_SEC) {
      console.log(
        `[SampleBarsFit] silence-padded ${(post.contentEndSec - startSec).toFixed(3)}s of content to ` +
          `${targetContentSec.toFixed(3)}s (${plan.impliedBars} bars @${targetBpm})`,
      );
    }
    // 3. Shared tail: fit the clean content clip to the scene's bar length.
    const fitted = await emitFit(
      trimmed,
      targetContentSec,
      workingSample,
      targetBars,
      targetBpm,
      targetDurationSec,
      stretched,
      true, // the trimmed clip always differs from workingSample → must ingest
      options,
    );
    return fitted.success ? { ...fitted, loopBars: plan.impliedBars } : fitted;
  } finally {
    await cleanupTempDir(trimDir);
  }
}

/**
 * Legacy fit: stretch by the stored BPM ratio, snap a trailing-silence tail to a
 * whole bar (best-effort), then chop / loop-stitch. Kept as the fallback for
 * non-PCM clips and extreme (out-of-[0.5,2]) stretches.
 */
async function legacyFitToBars(
  originalSample: DbSample,
  targetBpm: number,
  targetBars: 2 | 4 | 8 | 16,
  options: FitOptions,
  sourceBpmOverride?: number,
): Promise<FitToBarsResult> {
  // Prefer the authoritative tempo (folder label) over the stored `bpm` column
  // so a half/double-time MIR error doesn't drive the stretch ratio.
  const sourceBpm = sourceBpmOverride ?? originalSample.bpm;
  if (sourceBpm == null) {
    return {
      success: false,
      error: 'Original sample has no BPM metadata — cannot fit to bars without a tempo reference',
    };
  }

  // 1. Stretch to target BPM (no-op if already matching).
  let workingSample: DbSample = originalSample;
  let stretched = false;
  if (Math.abs(sourceBpm - targetBpm) >= 1e-6) {
    const stretchResult = await timeStretchAndIngest(originalSample, targetBpm, {
      sourceBpmOverride,
      forceRecompute: options.forceRecompute,
    });
    if (!stretchResult.success || !stretchResult.sample) {
      return { success: false, error: `Time-stretch failed: ${stretchResult.error ?? 'unknown'}` };
    }
    workingSample = stretchResult.sample;
    stretched = true;
  }

  // 2. Resolve the source duration (durationSeconds → derived → probed).
  const targetDurationSec = targetBars * 4 * (60 / targetBpm);
  let sourceDurationSec = workingSample.durationSeconds;
  if (sourceDurationSec == null && workingSample.durationBars != null && workingSample.bpm != null && workingSample.bpm > 0) {
    sourceDurationSec = (workingSample.durationBars * 240) / workingSample.bpm;
  }
  if (sourceDurationSec == null) {
    try {
      const probed = probeWavDurationSec(workingSample.filePath);
      if (probed != null && Number.isFinite(probed) && probed > 0) {
        sourceDurationSec = probed;
        // S-577 (D-452): on a project of the new engine a fit never changes an existing library row (it only adds
        // the fitted copy); the probe is simply not cached there.
        if (!isCoreProjectOpen() && !currentFitScratch()) {
          try {
            getSampleLibraryService().updateSample(workingSample.id, {
              durationSeconds: probed,
            });
          } catch (persistErr) {
            console.warn('[SampleBarsFit] Failed to persist probed durationSeconds:', persistErr);
          }
        }
      }
    } catch (probeErr) {
      console.warn(`[SampleBarsFit] WAV probe failed for ${workingSample.filePath}:`, probeErr);
    }
  }
  if (sourceDurationSec == null) {
    return {
      success: false,
      error: 'Working sample has no durationSeconds and the WAV header could not be probed — cannot compute bar fit',
    };
  }

  // 2.5 Trailing-silence-aware whole-bar snap (best-effort).
  const barSec = 4 * (60 / targetBpm);
  let effectiveSourcePath = workingSample.filePath;
  let effectiveDurationSec = sourceDurationSec;
  let snapped = false;
  let snapTmpDir: string | null = null;

  try {
    try {
      const snap = await computeSilenceSnap(workingSample.filePath, sourceDurationSec, barSec);
      if (snap.trimToSec != null) {
        snapTmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sas-fit-snap-'));
        effectiveSourcePath = path.join(snapTmpDir, `snap_${uuidv4()}.wav`);
        await chopWavToDuration(workingSample.filePath, effectiveSourcePath, snap.trimToSec);
        effectiveDurationSec = snap.trimToSec;
        snapped = true;
      }
    } catch (snapErr) {
      console.warn('[SampleBarsFit] trailing-silence snap failed (using untrimmed clip):', snapErr);
      if (snapTmpDir) {
        await cleanupTempDir(snapTmpDir);
        snapTmpDir = null;
      }
      effectiveSourcePath = workingSample.filePath;
      effectiveDurationSec = sourceDurationSec;
      snapped = false;
    }

    return await emitFit(
      effectiveSourcePath,
      effectiveDurationSec,
      workingSample,
      targetBars,
      targetBpm,
      targetDurationSec,
      stretched,
      snapped,
      options,
    );
  } finally {
    if (snapTmpDir) await cleanupTempDir(snapTmpDir);
  }
}

/**
 * Shared fit tail: given a source clip of `effectiveDurationSec` seconds, fit it
 * to exactly `targetBars` via passthrough / chop / loop-stitch and ingest the
 * result (deduping by fit filename + md5). `snapped` indicates the source path
 * is a derived temp clip (so a passthrough must still ingest, not return the
 * untrimmed working sample).
 */
async function emitFit(
  effectiveSourcePath: string,
  effectiveDurationSec: number,
  workingSample: DbSample,
  targetBars: number,
  targetBpm: number,
  targetDurationSec: number,
  stretched: boolean,
  snapped: boolean,
  options: FitOptions,
): Promise<FitToBarsResult> {
  const delta = effectiveDurationSec - targetDurationSec;
  const absDelta = Math.abs(delta);
  const fitFilename = buildFitFilename(workingSample.filename, targetBars, targetBpm);

  // Passthrough: the clip is already exactly targetBars.
  if (absDelta <= DURATION_EQUALITY_TOLERANCE_SEC) {
    if (!snapped) {
      // Nothing was derived — hand back the working sample as-is.
      return {
        success: true,
        sample: workingSample,
        operation: stretched ? 'stretch+passthrough' : 'passthrough',
      };
    }
    if (!options.forceRecompute) {
      const cachedFit = findExistingFit(fitFilename, targetBars, targetBpm);
      if (cachedFit) {
        return { success: true, sample: cachedFit, operation: stretched ? 'stretch+passthrough' : 'passthrough' };
      }
    }
    const ingested = await ingestFitResult(effectiveSourcePath, workingSample, targetBars, targetBpm, targetDurationSec);
    if (!ingested.success) return ingested;
    return { success: true, sample: ingested.sample, operation: stretched ? 'stretch+passthrough' : 'passthrough' };
  }

  // Already-fit cached version?
  if (!options.forceRecompute) {
    const cachedFit = findExistingFit(fitFilename, targetBars, targetBpm);
    if (cachedFit) {
      return { success: true, sample: cachedFit, operation: fitOperation(stretched, delta) };
    }
  }

  // Chop or loop-stitch the clip to exactly targetBars.
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sas-fit-bars-'));
  const tmpOut = path.join(tmpDir, `fit_${uuidv4()}.wav`);
  try {
    if (delta > 0) {
      // CHOP: truncate to the first `targetDurationSec` seconds.
      await chopWavToDuration(effectiveSourcePath, tmpOut, targetDurationSec);
    } else {
      // LOOP-STITCH: concatenate copies with a short crossfade until ≥ target,
      // then truncate to exact target.
      await loopStitchWavToDuration(effectiveSourcePath, tmpOut, targetDurationSec);
    }

    const ingested = await ingestFitResult(tmpOut, workingSample, targetBars, targetBpm, targetDurationSec);
    if (!ingested.success) return ingested;
    return { success: true, sample: ingested.sample, operation: fitOperation(stretched, delta) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, error: `Bars-fit operation failed: ${msg}` };
  } finally {
    await cleanupTempDir(tmpDir);
  }
}

// -----------------------------------------------------------------------------
// Loop-stitch — tile copies of a clip back-to-back to fill the target duration.
// The loop period is EXACTLY the source length, so every repeat's downbeat lands
// on the bar grid. A bar-aligned loop is seamless by construction (its end flows
// into its start), so no crossfade is used: the previous implementation
// overlapped a 25ms equal-power seam, which shortened the period by 25ms per
// repeat and dragged the groove ~75ms off-grid by the 4th copy. The generic WAV
// helpers it relies on (parse/decode/encode/build) live in `./wav-loop-trim`.
// -----------------------------------------------------------------------------

async function loopStitchWavToDuration(
  inputPath: string,
  outputPath: string,
  durationSec: number,
): Promise<void> {
  const buf = await fsp.readFile(inputPath);
  const fmt = parseWavHeader(buf);
  const sourceBytes = buf.slice(fmt.dataStart, fmt.dataStart + fmt.dataSize);
  const targetFrames = Math.round(durationSec * fmt.sampleRate);

  const srcSamples = decodeSamples(sourceBytes, fmt);
  const channels = fmt.channels;
  const srcFrames = Math.floor(srcSamples.length / channels); // EXACT loop period
  if (srcFrames <= 0) {
    throw new Error('loop-stitch: source clip has no frames');
  }

  // Butt-join: out[t] = src[t mod srcFrames]. The period stays exactly srcFrames
  // so the downbeat of every copy lands on the bar grid with no accumulating
  // drift. The trailing partial copy is the natural truncation of the loop.
  const out = new Float64Array(targetFrames * channels);
  for (let t = 0; t < targetFrames; t++) {
    const srcBase = (t % srcFrames) * channels;
    const dstBase = t * channels;
    for (let c = 0; c < channels; c++) {
      out[dstBase + c] = srcSamples[srcBase + c];
    }
  }

  const outBytes = encodeSamples(out, fmt);
  await fsp.writeFile(outputPath, buildWavBuffer(fmt, outBytes));
}

async function cleanupTempDir(dir: string): Promise<void> {
  try {
    if (fs.existsSync(dir)) {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  } catch (err) {
    console.warn('[sample-bars-fit-service] Failed to clean up temp dir:', err);
  }
}
