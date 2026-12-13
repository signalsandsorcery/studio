/**
 * Audio analysis tools — agent-facing audio feature extraction.
 *
 * `sas_analyze_audio(path)` wraps the existing
 * `audio-feature-service.extractAudioFeatures` so the chat-plugin agent can
 * "listen" to a rendered preview (or any audio file the user points to) and
 * reason about its objective characteristics: tempo, duration, sample rate,
 * channels.
 *
 * Current scope: BPM + duration + sampleRate + channels (via `analyze`),
 * key + mode + confidence (via `detect-key`), integrated LUFS + sample peak
 * (via `loudness`), and onset times (via `onset` — spectral-flux peak pick).
 * Each maps to a separate `sas-audio-tool` subcommand spawn.
 *
 * Consent model: this tool reads a file from the user's machine, so each
 * call goes through `requireConsent()` like fs-tools. Path uses the same
 * tilde-expansion as fs-tools.
 *
 * Why a dedicated tool (vs. asking the agent to shell out): the existing
 * `extractAudioFeatures` already handles binary-path discovery, env
 * sanitization (PYTHONPATH/PYTHONHOME stripping), and JSON parsing — re-
 * implementing that via shell_exec would duplicate ~200 lines and lose the
 * single chokepoint for analyzer upgrades.
 */

import { promises as fsp } from 'fs';
import path from 'path';
import os from 'os';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import {
  extractAudioFeatures,
  detectKey,
  measureLoudness,
  extractOnsets,
} from '../services/audio-feature-service';
import { requireConsent } from '../services/agent-consent';
import { startAsyncJob, type WorkflowOutcome } from '../services/async-job-helper';
import { tryFileUrlToPath } from '../../shared/file-url';

const ALLOWED_ANALYSES = ['bpm', 'key', 'loudness', 'onset'] as const;
type AnalysisMode = (typeof ALLOWED_ANALYSES)[number];

function resolvePath(p: string): string {
  if (!p || typeof p !== 'string') return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return path.resolve(p);
}

function consentDenied(action: string, resolved: string): OperationResult {
  return {
    success: false,
    action,
    message: `User denied consent for ${action}`,
    error: 'consent_denied',
    changes: { path: resolved },
    suggestion:
      'The user clicked Cancel on the consent dialog. Ask the user what they want to do instead, or skip the analysis.',
  };
}

export const sas_analyze_audio: ToolDefinition = {
  name: 'sas_analyze_audio',
  // S-392 (mgmt ruling): reads the user's files outside the project → the 'read_local' consent class.
  consentClass: 'read_local',
  cli: {
    command: 'analyze audio',
    examples: [
      'sas analyze audio --path /tmp/preview.wav',
      'sas analyze audio --path ~/Desktop/reference.wav --analyses bpm,key,loudness',
      'sas run sas_analyze_audio -p path=/tmp/scene.wav -p analyses=bpm,key',
    ],
  },
  description: `Analyze an audio file to extract objective features. Default mode runs the cheap BPM + duration + sample-rate + channels analysis; pass analyses=['bpm','key','loudness','onset'] to fan out to deeper subprocesses (Krumhansl-Schmuckler key/mode + BS.1770 LUFS + spectral-flux onset times).

WHEN TO USE: After sas_render_preview to "listen" to a rendered scene/track and reason about its characteristics, OR to inspect a reference WAV the user supplied. Ideal in critic-fix loops: render → analyze → reason → mutate → re-render → compare. Reach for key when judging harmonic compatibility; loudness when judging mix balance / is-it-too-quiet; onset when slicing a drum break, locating transients to align edits, or counting hits in a loop.
WHEN NOT TO USE: For perceptual qualities (mood, "muddiness", style) — the LLM should reason about those itself given the objective features. For analyzing an in-app scene without first rendering it, use sas_inspect_scene which has BPM/key from the contract directly.
INPUTS: path="/tmp/preview.wav" (required — supports ~). analyses=["bpm","key","loudness","onset"] (optional array, default ["bpm"]). Asks for consent on the path before reading; subsequent analyses on the same approval reuse it.
OUTPUTS: success → { changes: { resolvedPath, features: { bpm?, durationSeconds?, sampleRate?, channels?, key?, mode?, keyConfidence?, lufs?, peakDb?, silent? (true = silent input: lufs/peakDb are -inf, null in JSON), onsets?, onsetCount? }, analysesRun, analysesFailed? } }. Per-analysis failures degrade gracefully: the call still returns success=true with whichever analyses succeeded; failures are listed in analysesFailed[] with reasons.`,
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Audio file path. Supports ~ for home dir. Typically a file:// URL from sas_render_preview (strip the file:// prefix first) or a user-supplied reference.',
      },
      analyses: {
        type: 'array',
        items: { type: 'string', enum: [...ALLOWED_ANALYSES] },
        description: `Subset of [${ALLOWED_ANALYSES.join(', ')}]. Default ['bpm']. 'key' adds key+mode+confidence (Krumhansl-Schmuckler). 'loudness' adds integrated LUFS + sample peak (BS.1770). 'onset' adds an array of onset times in seconds (spectral-flux peak picking).`,
      },
      dependsOn: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional jobIds this analysis depends on. Useful for analyzing the OUTPUT of an export_audio or sas_render_preview without polling: pass the render jobId here.',
      },
    },
    required: ['path'],
  },
  async handler(params): Promise<OperationResult> {
    const rawPath = params.path as string;
    if (!rawPath || typeof rawPath !== 'string') {
      return {
        success: false,
        action: 'sas_analyze_audio',
        message: 'sas_analyze_audio requires a string path',
        error: 'missing_path',
        suggestion:
          'Pass `path` pointing at the WAV/MP3/etc. to analyze. After sas_render_preview, strip the `file://` prefix from the returned URL.',
      };
    }

    const analyses = normalizeAnalyses(params.analyses);
    if (!analyses.ok) return analyses.errorResult;

    // Parse a file:// URL if the agent passed the raw URL from
    // sas_render_preview unchanged (a bare prefix-slice leaves a leading
    // slash before the Windows drive letter and skips %-decoding).
    const trimmed = tryFileUrlToPath(rawPath) ?? rawPath;
    const resolved = resolvePath(trimmed);

    let size: number | undefined;
    try {
      const st = await fsp.stat(resolved);
      if (!st.isFile()) {
        return {
          success: false,
          action: 'sas_analyze_audio',
          message: `${resolved} is not a regular file`,
          error: 'not_a_file',
          suggestion: 'Pass a path to an audio file, not a directory.',
        };
      }
      size = st.size;
    } catch (err) {
      return {
        success: false,
        action: 'sas_analyze_audio',
        message: `Cannot stat ${resolved}`,
        error: err instanceof Error ? err.message : String(err),
        suggestion:
          'Check the path exists and the app has permission to read it. If the path came from sas_render_preview, strip the file:// prefix.',
      };
    }

    const { approved } = await requireConsent({
      action: 'Analyze audio file',
      reason: `The chat-plugin agent wants to read an audio file on your machine to extract: ${analyses.modes.join(', ')}.`,
      details: { path: resolved, size, analyses: analyses.modes },
    });
    if (!approved) return consentDenied('sas_analyze_audio', resolved);

    // (Async) — run the analyses in the background. Consent is a SYNC gate
    // (must happen before the job runs to capture the user's intent).
    const depsRaw = params.dependsOn;
    const dependsOn = Array.isArray(depsRaw) && depsRaw.every((d) => typeof d === 'string')
      ? (depsRaw as string[])
      : undefined;

    return startAsyncJob(
      {
        toolName: 'sas_analyze_audio',
        metadata: { resolvedPath: resolved, analyses: analyses.modes },
        etaSeconds: { min: 2, max: 30 },
        blockingDownstream: [],
        resultLabel: 'audio analysis',
        dependsOn,
      },
      async (reportProgress): Promise<WorkflowOutcome<OperationResult>> => {
        reportProgress(10, `Running analyses: ${analyses.modes.join(', ')}…`);

        // Run the requested analyses in parallel — independent subprocesses.
        const features: Record<string, unknown> = {};
        const analysesFailed: Array<{ mode: AnalysisMode; reason: string }> = [];
        const analysesRun: AnalysisMode[] = [];

        const tasks = analyses.modes.map(async (mode) => {
          if (mode === 'bpm') {
            const r = await extractAudioFeatures(resolved);
            if (r.success && r.features) {
              features.bpm = r.features.bpm;
              features.durationSeconds = r.features.durationSeconds;
              features.sampleRate = r.features.sampleRate;
              features.channels = r.features.channels;
              analysesRun.push('bpm');
            } else {
              analysesFailed.push({ mode: 'bpm', reason: r.error ?? 'analysis_failed' });
            }
          } else if (mode === 'key') {
            const r = await detectKey(resolved);
            if (r.success && r.estimate) {
              features.key = r.estimate.key;
              features.mode = r.estimate.mode;
              features.keyLabel = r.estimate.keyLabel;
              features.keyConfidence = r.estimate.confidence;
              analysesRun.push('key');
            } else {
              analysesFailed.push({ mode: 'key', reason: r.error ?? 'analysis_failed' });
            }
          } else if (mode === 'loudness') {
            const r = await measureLoudness(resolved);
            if (r.success && r.measurement) {
              features.lufs = r.measurement.lufs;
              features.peakDb = r.measurement.peakDb;
              features.peakLinear = r.measurement.peakLinear;
              // S-389 follow-up: silent input says so (lufs/peakDb -inf → null in JSON), never "0 LUFS".
              if (!Number.isFinite(r.measurement.lufs)) features.silent = true;
              analysesRun.push('loudness');
            } else {
              analysesFailed.push({ mode: 'loudness', reason: r.error ?? 'analysis_failed' });
            }
          } else if (mode === 'onset') {
            const r = await extractOnsets(resolved);
            if (r.success && r.detection) {
              features.onsets = r.detection.onsets;
              features.onsetCount = r.detection.count;
              analysesRun.push('onset');
            } else {
              analysesFailed.push({ mode: 'onset', reason: r.error ?? 'analysis_failed' });
            }
          }
        });
        await Promise.all(tasks);

        // All-failed = surface as a workflow failure (terminal failed job).
        if (analysesRun.length === 0) {
          return {
            ok: false,
            error: `Audio analysis failed for ${resolved} (no analyses succeeded). The audio processor binary may be missing or the file may be in an unsupported format.`,
          };
        }

        reportProgress(95, 'Analyses complete');
        const summary = summarizeFeatures(features, analysesRun);
        return {
          ok: true,
          data: {
            success: true,
            action: 'sas_analyze_audio',
            message: `Analyzed ${path.basename(resolved)}: ${summary}`,
            changes: {
              resolvedPath: resolved,
              features,
              analysesRun,
              ...(analysesFailed.length > 0 ? { analysesFailed } : {}),
            },
          },
        };
      },
    );
  },
};

// ---------------------------------------------------------------------------
// Helpers (input validation + summary formatting)
// ---------------------------------------------------------------------------

function normalizeAnalyses(
  raw: unknown
):
  | { ok: true; modes: AnalysisMode[] }
  | { ok: false; errorResult: OperationResult } {
  if (raw === undefined || raw === null) {
    return { ok: true, modes: ['bpm'] };
  }
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      errorResult: {
        success: false,
        action: 'sas_analyze_audio',
        message: `analyses must be an array, got ${typeof raw}`,
        error: 'invalid_analyses',
        suggestion: `Pass analyses as an array, e.g. analyses=['bpm','key','loudness'].`,
      },
    };
  }
  const seen = new Set<AnalysisMode>();
  for (const item of raw) {
    if (typeof item !== 'string' || !ALLOWED_ANALYSES.includes(item as AnalysisMode)) {
      return {
        ok: false,
        errorResult: {
          success: false,
          action: 'sas_analyze_audio',
          message: `Unknown analysis mode '${String(item)}'. Allowed: ${ALLOWED_ANALYSES.join(', ')}.`,
          error: 'invalid_analyses',
          suggestion: `Pick from ${ALLOWED_ANALYSES.join(', ')}.`,
        },
      };
    }
    seen.add(item as AnalysisMode);
  }
  if (seen.size === 0) {
    return { ok: true, modes: ['bpm'] };
  }
  return { ok: true, modes: Array.from(seen) };
}

function summarizeFeatures(features: Record<string, unknown>, run: AnalysisMode[]): string {
  const parts: string[] = [];
  if (run.includes('bpm') && typeof features.bpm === 'number') {
    parts.push(
      `${(features.bpm as number).toFixed(1)} BPM, ${(features.durationSeconds as number).toFixed(2)}s, ${features.sampleRate}Hz, ${features.channels}ch`
    );
  }
  if (run.includes('key') && typeof features.keyLabel === 'string') {
    parts.push(`${features.keyLabel} (conf=${(features.keyConfidence as number).toFixed(2)})`);
  }
  if (run.includes('loudness') && typeof features.lufs === 'number') {
    const lufs = features.lufs as number;
    const peak = features.peakDb as number;
    parts.push(`${Number.isFinite(lufs) ? lufs.toFixed(1) : '-∞'} LUFS / peak ${Number.isFinite(peak) ? peak.toFixed(1) : '-∞'} dB`);
  }
  if (run.includes('onset') && typeof features.onsetCount === 'number') {
    parts.push(`${features.onsetCount} onsets`);
  }
  return parts.join('; ') || 'no features extracted';
}

export const audioAnalysisTools: ToolDefinition[] = [sas_analyze_audio];
