/**
 * Audition tools — the producer's "ears" (Phase 3a).
 *
 * `sas_audition` is the one-call verify leg: render (cache-aware) → analyze
 * → compare against the scene's musical contract → structured verdict. It
 * replaces the agent's previous 3-call recipe (sas_render_preview → strip
 * file:// → sas_analyze_audio → eyeball the contract) with a single tool
 * whose `changes.verdict` booleans ARE the contract.
 *
 * Composition, not duplication: rendering reuses
 * `audio-preview-service.getOrRender` (render-cache aware) and analysis
 * calls `audio-feature-service` directly. No consent gate — unlike
 * `sas_analyze_audio` (arbitrary user paths), this only ever reads the
 * app's OWN render output.
 */

import type {
  ToolDefinition,
  OperationResult,
} from '../../shared/types/tool-registry.types';
import { getOrRender } from '../services/audio-preview-service';
import {
  extractAudioFeatures,
  detectKey,
  measureLoudness,
} from '../services/audio-feature-service';
import { getSharedEngine } from '../../audio-engine/engine-client';
import { mkRemediation } from '../services/next-steps-engine';
import { requireProjectAsync, requireActiveScene, findSceneBySelector } from './lib/prerequisites';
import { tryFileUrlToPath } from '../../shared/file-url';
import { compareKeys, normalizeMode, pitchClassOf } from '../../shared/utils/key-compare';

// -----------------------------------------------------------------------------
// Pure verdict helpers (exported via _internals for unit tests)
// -----------------------------------------------------------------------------

/** |delta| tolerance for "the BPM matches" — analysis quantization plus
 *  engine rounding make exact equality unrealistic. */
const BPM_TOLERANCE = 1.5;

interface BpmVerdict {
  /** measured − contract, after choosing the best 1×/2×/0.5× interpretation. */
  bpmDelta: number | null;
  bpmMatches: boolean | null;
  /** Which multiple matched best: 1, 2, or 0.5 (BPM detectors often lock
   *  onto half/double time; that is not a tempo error). */
  matchedMultiple?: number;
}

function computeBpmVerdict(
  measuredBpm: number | null,
  contractBpm: number | null,
): BpmVerdict {
  if (
    measuredBpm === null ||
    contractBpm === null ||
    !Number.isFinite(measuredBpm) ||
    !Number.isFinite(contractBpm) ||
    contractBpm <= 0
  ) {
    return { bpmDelta: null, bpmMatches: null };
  }
  let best: { delta: number; multiple: number } | null = null;
  for (const multiple of [1, 2, 0.5]) {
    const delta = measuredBpm * multiple - contractBpm;
    if (best === null || Math.abs(delta) < Math.abs(best.delta)) {
      best = { delta, multiple };
    }
  }
  const chosen = best as { delta: number; multiple: number };
  const rounded = Math.round(chosen.delta * 100) / 100;
  return {
    bpmDelta: rounded,
    bpmMatches: Math.abs(chosen.delta) <= BPM_TOLERANCE,
    ...(chosen.multiple !== 1 ? { matchedMultiple: chosen.multiple } : {}),
  };
}

/** dBFS sample peak above this reads as clipping. */
const CLIPPING_PEAK_DB = -0.1;

const VALID_ANALYSES = new Set(['bpm', 'key', 'loudness']);

function normalizeAnalyses(raw: unknown): string[] {
  if (!Array.isArray(raw)) return ['bpm', 'key'];
  const filtered = raw
    .filter((a): a is string => typeof a === 'string')
    .map((a) => a.toLowerCase())
    .filter((a) => VALID_ANALYSES.has(a));
  return filtered.length > 0 ? filtered : ['bpm', 'key'];
}

export const sas_audition: ToolDefinition = {
  name: 'sas_audition',
  scope: 'scene',
  autoBindSceneId: true,
  cli: {
    command: 'audition',
    examples: [
      'sas audition',
      'sas audition --track-id t-abc',
      'sas run sas_audition -p analyses=bpm,key,loudness',
    ],
  },
  description: `Listen to the active scene (or one track) and check it against the scene's musical contract in ONE call: render (cache-aware) → analyze → verdict.

WHEN TO USE: After an audible milestone when the user named an OBJECTIVE constraint (a key, a BPM, "match the contract") — call ONCE and read changes.verdict. Also for "does this sound right?"-style objective checks.
WHEN NOT TO USE: Subjective qualities ("punchier", "darker") — analysis can't judge those; let the user listen. Don't loop audition→regenerate unless the user asks.
INPUTS: sceneId (optional — auto-bound to the active scene), trackId (optional — bounce one track in isolation), analyses (optional array, default ["bpm","key"]; add "loudness" for LUFS/clipping), refresh (optional bool — force re-render).
OUTPUTS: success → { changes: { audio: { url, contentHash, durationSeconds }, measured: { bpm?, key?, mode?, keyConfidence?, lufs?, peakDb?, silent? (true = the render is silent: lufs/peakDb are -inf, null in JSON) }, contract: { bpm, key, mode }, verdict: { bpmDelta, bpmMatches, keyMatches, clipping } } }. Verdict semantics: booleans are the contract — true=verified, false=mismatch (report + offer to fix), null=could not check (missing contract value or analysis failure; NOT a mismatch). bpmDelta accounts for half/double-time detection (see matchedMultiple). analysesFailed[] lists degraded analyses.`,
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: {
        type: 'string',
        description: 'Scene to audition (auto-bound to the active scene when omitted)',
      },
      trackId: {
        type: 'string',
        description: 'Bounce only this track inside its scene',
      },
      analyses: {
        type: 'array',
        items: { type: 'string', enum: ['bpm', 'key', 'loudness'] },
        description: 'Analyses to run. Default ["bpm","key"].',
      },
      refresh: {
        type: 'boolean',
        description: 'Force re-render even if the render cache is fresh',
      },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('sas_audition');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const sceneCheck = requireActiveScene('sas_audition');
    if (!sceneCheck.ok) return sceneCheck.errorResult;

    // S-346: an explicit scene selector resolves to one of this project's
    // scenes — never straight to scene.renderOnly (a deck clone or a "Deck: …"
    // folder renders there too). The active scene is already a DB id.
    let sceneId = sceneCheck.sceneId;
    if (typeof params.sceneId === 'string' && params.sceneId.trim() !== '') {
      const selected = await findSceneBySelector(params.sceneId, 'sas_audition');
      if (!selected.ok) return selected.errorResult;
      sceneId = selected.dbSceneId ?? selected.sceneName;
    }
    const trackId = params.trackId as string | undefined;
    const analyses = normalizeAnalyses(params.analyses);

    // 1. Render (cache-aware).
    const render = await getOrRender({
      sceneId: trackId ? undefined : sceneId,
      trackId,
      refresh: params.refresh as boolean | undefined,
    });
    if (!render.ok) {
      return {
        success: false,
        action: 'sas_audition',
        message: `Render failed: ${render.error}`,
        error: render.error,
        remediation: mkRemediation(
          render.code === 'engine_unreachable' ? 'engine_unreachable' : 'unknown',
          { retryable: render.code === 'engine_unreachable' },
        ),
      };
    }
    const preview = render.preview;

    // 2. Analyze.
    const analysis = await analyzeAudition(preview.url, analyses);

    // 3. Contract — scene musical context + live transport BPM (the same
    //    sources get_musical_context reads).
    const contractKey: string | null = null;
    const contractMode: string | null = null;
    let contractBpm: number | null = null;
    // The scene's key and mode were the retired music DB's (D-672): the read threw, so the verdict's contract key and
    // mode read null below.
    try {
      const engine = await getSharedEngine();
      const bpmResult = await engine.transportGetBPM();
      if (bpmResult.ok && typeof bpmResult.data === 'number') {
        contractBpm = bpmResult.data;
      }
    } catch {
      // Engine unreachable for BPM only — render already succeeded, so
      // report what we can rather than failing the audition.
    }

    // 4. Verdict.
    return auditionReply(preview, analysis, { bpm: contractBpm, key: contractKey, mode: contractMode }, sceneId, trackId);
  },
};

/** What sas_audition measured (S-638: shared with the core route, core-export-handlers.ts). */
export interface AuditionAnalysis {
  measured: Record<string, unknown>;
  analysesFailed: Array<{ analysis: string; reason: string }>;
}

/**
 * Step 2 of sas_audition: analyze the rendered file. Per-analysis failures degrade gracefully (same contract as
 * sas_analyze_audio): the verdict reads null for what we couldn't measure; the call itself still succeeds.
 */
export async function analyzeAudition(url: string, analyses: readonly string[]): Promise<AuditionAnalysis> {
  // fileUrlToPath, not a slice: slicing 'file://' off 'file:///C:/…' leaves
  // a leading slash before the drive letter, which broke every audition on
  // Windows.
  const wavPath = tryFileUrlToPath(url) ?? url;
  const measured: Record<string, unknown> = {};
  const analysesFailed: Array<{ analysis: string; reason: string }> = [];

  if (analyses.includes('bpm')) {
    const features = await extractAudioFeatures(wavPath);
    if (features.success && features.features) {
      measured.bpm = features.features.bpm;
      measured.durationSeconds = features.features.durationSeconds;
    } else {
      analysesFailed.push({ analysis: 'bpm', reason: features.error ?? 'unknown' });
    }
  }
  if (analyses.includes('key')) {
    const keyResult = await detectKey(wavPath);
    if (keyResult.success && keyResult.estimate) {
      measured.key = keyResult.estimate.key;
      measured.mode = keyResult.estimate.mode;
      measured.keyConfidence = keyResult.estimate.confidence;
    } else {
      analysesFailed.push({ analysis: 'key', reason: keyResult.error ?? 'unknown' });
    }
  }
  if (analyses.includes('loudness')) {
    const loudness = await measureLoudness(wavPath);
    if (loudness.success && loudness.measurement) {
      measured.lufs = loudness.measurement.lufs;
      measured.peakDb = loudness.measurement.peakDb;
      // S-389 follow-up: a silent render says so (its levels are -inf → null in JSON), never "0 LUFS".
      if (!Number.isFinite(loudness.measurement.lufs)) measured.silent = true;
    } else {
      analysesFailed.push({ analysis: 'loudness', reason: loudness.error ?? 'unknown' });
    }
  }
  return { measured, analysesFailed };
}

/** The audio an audition reply names (an AudioPreview, or the core's preview). */
export interface AuditionAudio {
  url: string;
  contentHash: string;
  durationSeconds: number;
  cacheHit: boolean;
  summary: string;
}

/** Step 4 of sas_audition: the verdict against the contract, and the tool's reply. */
export function auditionReply(
  preview: AuditionAudio,
  analysis: AuditionAnalysis,
  contract: { bpm: number | null; key: string | null; mode: string | null },
  sceneId: string,
  trackId: string | undefined,
): OperationResult {
  const { measured, analysesFailed } = analysis;
  const contractBpm = contract.bpm;
  const contractKey = contract.key;
  const contractMode = contract.mode;
  const bpmVerdict = computeBpmVerdict(
    typeof measured.bpm === 'number' ? measured.bpm : null,
    contractBpm,
  );
  const keyMatches = compareKeys(
    typeof measured.key === 'string' ? measured.key : null,
    typeof measured.mode === 'string' ? measured.mode : null,
    contractKey,
    contractMode,
  );
  const clipping =
    typeof measured.peakDb === 'number' ? measured.peakDb > CLIPPING_PEAK_DB : null;

  const verdict = {
    bpmDelta: bpmVerdict.bpmDelta,
    bpmMatches: bpmVerdict.bpmMatches,
    ...(bpmVerdict.matchedMultiple !== undefined
      ? { matchedMultiple: bpmVerdict.matchedMultiple }
      : {}),
    keyMatches,
    clipping,
  };

  const mismatches: string[] = [];
  if (verdict.bpmMatches === false) {
    mismatches.push(`bpm off by ${verdict.bpmDelta}`);
  }
  if (verdict.keyMatches === false) {
    mismatches.push(
      `key is ${String(measured.key)} ${String(measured.mode ?? '')} vs contract ${contractKey ?? '?'} ${contractMode ?? ''}`.trim(),
    );
  }
  if (verdict.clipping === true) mismatches.push('output is clipping');

  return {
    success: true,
    action: 'sas_audition',
    message:
      mismatches.length === 0
        ? `Audition OK: ${preview.summary}`
        : `Audition found mismatches: ${mismatches.join('; ')}`,
    changes: {
      audio: {
        url: preview.url,
        contentHash: preview.contentHash,
        durationSeconds: preview.durationSeconds,
        cacheHit: preview.cacheHit,
      },
      measured,
      contract: { bpm: contractBpm, key: contractKey, mode: contractMode },
      verdict,
      ...(analysesFailed.length > 0 ? { analysesFailed } : {}),
      sceneId,
      ...(trackId ? { trackId } : {}),
    },
  };
}

export const auditionTools: ToolDefinition[] = [sas_audition];

/** Test seam for the pure verdict helpers. */
export const _internals = {
  compareKeys,
  computeBpmVerdict,
  normalizeAnalyses,
  pitchClassOf,
  normalizeMode,
  BPM_TOLERANCE,
  CLIPPING_PEAK_DB,
};
