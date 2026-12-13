/**
 * Stem splitting tool — agent-facing source decomposition.
 *
 * `sas_split_stems(path)` wraps the existing `splitStems()` service (Demucs
 * via the bundled `sas-stem-splitter` binary). Given an audio file, returns
 * the four time-aligned stem WAV paths (vocals, drums, bass, other) so the
 * agent can analyze each layer in isolation — the upstream half of the
 * "drop in a reference track, learn what it sounds like" flow.
 *
 * Consent model: matches `sas_analyze_audio` — reads a file from the user's
 * machine, runs a heavy ML subprocess for minutes, so the call goes through
 * `requireConsent()`. The consent message surfaces the file size AND the
 * expected duration so the user knows what they're approving.
 *
 * Project scope: 'project'. Like the other audio-analysis tools, this
 * doesn't depend on an active scene — the user-supplied path is the input.
 *
 * Why an agent tool when `host.splitStems(trackId)` already exists: the
 * PluginHost variant requires a track that's owned by the calling plugin
 * AND auto-creates child tracks in the project. The agent path needs to
 * work on arbitrary reference audio (e.g. a Daft Punk track the user
 * pasted in) without mutating the project — so it's a separate, simpler
 * shape.
 */

import { promises as fsp } from 'fs';
import path from 'path';
import os from 'os';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { splitStems, type StemFileInfo } from '../services/stem-split-service';
import { splitterModelFor } from '../services/stem-splitter-model';
import { StemSplitterInstallerService } from '../services/stem-splitter-installer';
import { requireConsent } from '../services/agent-consent';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import { startAsyncJob, type WorkflowOutcome } from '../services/async-job-helper';
import { tryFileUrlToPath } from '../../shared/file-url';

const ACTION = 'sas_split_stems';

const SUPPORTED_EXTENSIONS = new Set(['.wav', '.mp3', '.flac', '.m4a', '.aac', '.ogg', '.aiff', '.aif']);

function resolvePath(p: string): string {
  if (!p || typeof p !== 'string') return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return path.resolve(p);
}

function consentDenied(resolved: string): OperationResult {
  return {
    success: false,
    action: ACTION,
    message: `User denied consent for ${ACTION}`,
    error: 'consent_denied',
    changes: { path: resolved },
    suggestion:
      'The user clicked Cancel on the consent dialog. Ask the user what they want to do instead, or skip the stem split.',
  };
}

export const sas_split_stems: ToolDefinition = {
  name: ACTION,
  // S-387: the AST walker reads only literal names, so this async-job tool declares it by hand.
  asyncJob: true,
  // S-392 (mgmt ruling): reads a user audio file outside the project → the 'read_local' consent class.
  consentClass: 'read_local',
  cli: {
    command: 'split stems',
    examples: [
      'sas split stems --path ~/Desktop/reference.wav',
      'sas run sas_split_stems -p path=/tmp/preview.wav',
    ],
  },
  description: `Decompose an audio file into four time-aligned stem WAVs (vocals, drums, bass, other) using the bundled Demucs model (htdemucs, one model for all four stems, run across the processor cores). The stems are sample-accurate against the source — analyzing them with sas_analyze_audio gives per-layer BPM/key/loudness.

WHEN TO USE: Reference-track analysis ("how does the bass sit relative to the drums in this Daft Punk track?"), source separation to isolate a part the user wants to compare against their own mix, or the upstream half of a closed-loop mix-balance workflow (split → per-stem LUFS → diff against your scene's per-track LUFS).
WHEN NOT TO USE: For analyzing a scene you've already rendered per-track (sas_render_preview already supports trackIds=[t] for layer-level renders — no separation needed). For isolating a stem from a single existing in-project track (use the Stems plugin's STEMS button, which auto-creates child tracks). For files shorter than ~4 seconds (Demucs needs a meaningful window).
COST: Slow. On Apple Silicon a 3-minute song takes about 3–4 minutes (on the performance cores); on Linux and Windows x86-64 about 7–8 minutes on a 4-core desktop CPU. Fewer threads run when memory is short. It runs as long as it keeps making progress (stopped after 10 minutes without progress, or 4 hours in all), and the user is told the expected time once it is known. On Linux and Windows it needs a processor with AVX2 and FMA. Each call asks for consent so the user can decline if they don't want to wait.
INPUTS: path="/tmp/reference.wav" (required, supports ~). Accepts .wav .mp3 .flac .m4a .aac .ogg .aiff .aif. Strip file:// prefixes — if it came from sas_render_preview, the URL works but the literal path is cleaner.
OUTPUTS: success → { changes: { resolvedPath, stems: [{ stemType: 'vocals'|'drums'|'bass'|'other', filePath: '/abs/path/...wav' }, ...] } }. The four stems live in a temp directory that persists until the OS cleans it up; copy them somewhere durable if you need them long-term. Failure → structured remediation: 'fs_path_invalid' if the file doesn't exist or has an unsupported extension; 'engine_unreachable' if the stem splitter binary is missing/un-pingable; 'validation_failed' if the splitter ran but produced no stems; "can't run on this computer" with the reason and remedy when a system requirement is not met (an AVX2/FMA processor on Linux and Windows, or about 2 GB of free memory); 'unknown' on caught exceptions.`,
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Audio file path. Supports ~ for home dir, strips file:// prefix. Typical sources: a reference WAV the user dropped in, a sas_render_preview output, or a path the agent fetched via shell_exec curl.',
      },
      dependsOn: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional jobIds this split depends on. Useful for splitting the output of an export_audio without polling: pass the export jobId here.',
      },
    },
    required: ['path'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      resolvedPath: { type: 'string', description: 'Absolute, ~-expanded path that was analyzed' },
      stems: {
        type: 'array',
        description: 'Four time-aligned stem entries, each { stemType: "vocals"|"drums"|"bass"|"other", filePath: "/abs/path.wav" }. Order not guaranteed — key by stemType.',
      },
    },
    required: ['resolvedPath', 'stems'],
  },
  async handler(params): Promise<OperationResult> {
    const rawPath = params.path as string;
    if (!rawPath || typeof rawPath !== 'string') {
      const remediation = mkRemediation('fs_path_invalid', {
        reason: 'sas_split_stems requires a string path.',
        fix: 'Pass `path` pointing at the audio file to split.',
      });
      return {
        success: false,
        action: ACTION,
        message: 'sas_split_stems requires a string path',
        error: 'missing_path',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    // Mirror sas_analyze_audio: agents sometimes paste the file:// URL from
    // sas_render_preview verbatim. Parse it properly (a bare slice leaves a
    // leading slash before the Windows drive letter and skips %-decoding).
    const trimmed = tryFileUrlToPath(rawPath) ?? rawPath;
    const resolved = resolvePath(trimmed);

    const ext = path.extname(resolved).toLowerCase();
    if (!SUPPORTED_EXTENSIONS.has(ext)) {
      const remediation = mkRemediation('fs_path_invalid', {
        reason: `Unsupported audio extension '${ext}'. Demucs accepts: ${Array.from(SUPPORTED_EXTENSIONS).join(', ')}.`,
        fix: `Convert the file to WAV (or any supported extension) first — shell_exec ffmpeg -i <input> <output.wav>.`,
      });
      return {
        success: false,
        action: ACTION,
        message: `Unsupported audio extension '${ext}' for ${resolved}`,
        error: 'unsupported_extension',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    let size: number | undefined;
    try {
      const st = await fsp.stat(resolved);
      if (!st.isFile()) {
        const remediation = mkRemediation('fs_path_invalid', {
          reason: `${resolved} is not a regular file.`,
          fix: 'Pass a path to an audio file, not a directory.',
        });
        return {
          success: false,
          action: ACTION,
          message: `${resolved} is not a regular file`,
          error: 'not_a_file',
          remediation,
          suggestion: remediationToSuggestion(remediation),
        };
      }
      size = st.size;
    } catch (err) {
      const remediation = mkRemediation('fs_path_invalid', {
        reason: `Cannot stat ${resolved}: ${err instanceof Error ? err.message : String(err)}.`,
        fix: 'Check the path exists and the app has permission to read it. If the path came from sas_render_preview, strip the file:// prefix.',
      });
      return {
        success: false,
        action: ACTION,
        message: `Cannot stat ${resolved}`,
        error: err instanceof Error ? err.message : String(err),
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    // Fast-fail if the binary isn't installed — surface as engine_unreachable
    // with a clear remediation before we get the user to approve a consent
    // dialog for a tool that can't actually run.
    if (!StemSplitterInstallerService.isAvailable()) {
      const remediation = mkRemediation('engine_unreachable', {
        reason: 'The bundled stem-splitter binary is not installed.',
        fix: 'Restart the app to trigger the auto-installer, or run `npm run build:native:stem-splitter` to rebuild the binary.',
      });
      return {
        success: false,
        action: ACTION,
        message: 'Stem splitter binary unavailable',
        error: 'stem_splitter_not_installed',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    const { approved } = await requireConsent({
      action: 'Split audio into stems',
      reason: `The chat-plugin agent wants to decompose an audio file into 4 stems (vocals, drums, bass, other) using Demucs. This is a heavy ML operation — typically 30s to 5min on this machine.`,
      details: { path: resolved, size, model: splitterModelFor(), estimatedRuntime: process.platform === 'darwin' ? '30s–5min' : 'several minutes (about 8 for a 3-minute song on a 4-core desktop CPU)' },
    });
    if (!approved) return consentDenied(resolved);

    // (Async) — Demucs runs as a subprocess for 30s-5min. Wrap so the agent
    // gets a jobId immediately and can chain dependents (sas_analyze_audio on
    // the produced stems) via dependsOn.
    const depsRaw = params.dependsOn;
    const dependsOn = Array.isArray(depsRaw) && depsRaw.every((d) => typeof d === 'string')
      ? (depsRaw as string[])
      : undefined;

    return startAsyncJob(
      {
        toolName: ACTION,
        metadata: { resolvedPath: resolved },
        etaSeconds: { min: 30, max: 300 },
        blockingDownstream: [],
        resultLabel: 'stem split',
        dependsOn,
      },
      async (reportProgress): Promise<WorkflowOutcome<OperationResult>> => {
        try {
          reportProgress(5, `Splitting stems (Demucs ${splitterModelFor()})…`);
          const result = await splitStems(resolved);

          if (!result.success) {
            // D-872: an unmet system requirement is said as such, with the splitter's reason and remedy.
            const error = result.requirement
              ? `Stem splitting can't run on this computer (${result.requirement} requirement): ${result.error ?? 'a system requirement is not met'}`
              : `Stem splitting failed for ${path.basename(resolved)}: ${result.error ?? 'unknown error'}`;
            // #579 (D-499): a known requirement keeps its stable code for the agent (DISK_SPACE)
            return result.errorCode
              ? { ok: false, error, data: { success: false, action: ACTION, message: error, error: result.errorCode } }
              : { ok: false, error };
          }

          if (result.stems.length === 0) {
            return {
              ok: false,
              error: `Stem splitter produced no stems for ${path.basename(resolved)}. The source file may be too short or have an unusual structure.`,
            };
          }

          const stems: Array<{ stemType: StemFileInfo['stemType']; filePath: string }> = result.stems.map(
            (s) => ({ stemType: s.stemType, filePath: s.filePath }),
          );

          reportProgress(95, `Stems written (${stems.length})`);
          const stemSummary = stems.map((s) => s.stemType).join(', ');
          return {
            ok: true,
            data: {
              success: true,
              action: ACTION,
              message: `Split ${path.basename(resolved)} into ${stems.length} stems: ${stemSummary}`,
              changes: {
                resolvedPath: resolved,
                stems,
              },
              nextSteps: stems.map((s) => ({
                description: `Analyze the ${s.stemType} stem (BPM + key + loudness)`,
                cli: `sas run sas_analyze_audio -p path=${s.filePath} -p analyses=bpm,key,loudness`,
                mcp: {
                  tool: 'sas_analyze_audio',
                  args: { path: s.filePath, analyses: ['bpm', 'key', 'loudness'] },
                },
                priority: s.stemType === 'drums' ? 'primary' : 'secondary',
              })),
            },
          };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return { ok: false, error: `Unhandled error during stem splitting: ${msg}` };
        }
      },
    );
  },
};

export const stemTools: ToolDefinition[] = [sas_split_stems];
