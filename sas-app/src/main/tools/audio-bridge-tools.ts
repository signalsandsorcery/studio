/**
 * Audio-bridge tools — expose the bundled `sas-audio-tool` binary
 * as ToolRegistry actions so agents (CLI, MCP, chat-plugin auto-discovery)
 * can run file→file audio processing without per-client integration.
 *
 * Only `process_audio` is registered at this layer because it's genuinely
 * stateless (input path + ops → output path). The `exportTrackAudio` /
 * `replaceTrackAudio` PluginHost methods stay plugin-scoped — they touch
 * track ownership, scene state, and DB rows; they're not file→file ops
 * and don't fit the ToolRegistry shape cleanly.
 *
 * Section 16 / SDK 1.2.0 of docs-ai-planning/ai-orchestration-design.md.
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import type { AudioProcessingOp } from '../../shared/types/plugin-sdk.types';
import { extractAudioFeatures } from '../services/audio-feature-service';
import { FFMPEG_MISSING_MESSAGE, FfmpegError, runFfmpegCompress } from '../services/ffmpeg-compress';

const VALID_TOOLS = [
  'normalize',
  'compress',
  'eq',
  'reverb',
  'pitch-shift',
  'time-stretch',
  'filter',
  'gain',
  'limit',
  'trim',
] as const;

export const process_audio: ToolDefinition = {
  name: 'process_audio',
  deferLoading: true,
  cli: {
    command: 'audio process',
    examples: [
      'sas run process_audio --json-body \'{"inputPath":"/in.wav","outputPath":"/out.wav","operations":["trim"]}\'',
    ],
  },
  description: `Run a chain of audio operations on a WAV file via the bundled sas-audio-tool (compress: the bundled ffmpeg's acompressor). File-in, file-out — does not touch scenes or tracks.

WHEN TO USE: Agent has an audio file (from export_audio, from export_track_audio, or user-supplied) and wants to transform it: normalize, compress, EQ, pitch-shift, time-stretch, filter, gain, limit. Ops chain in order, each producing a temp file that feeds the next.
WHEN NOT TO USE: To replace a track's audio in the scene after processing, call a plugin that exposes replaceTrackAudio (chat panel). For scene-level or track-level render, use export_audio. For MIDI-to-audio, use export_audio first.
INPUTS: inputPath="/tmp/bass.wav" (required, must exist), operations=[{tool:"pitch-shift",params:{semitones:-12}},{tool:"normalize"}] (required). Supported tools: ${VALID_TOOLS.join(', ')}. compress params: threshold in dBFS [-60, 0] (default -20), ratio [1, 20] (default 4).
OUTPUTS: success → { changes: { outputPath, opsApplied } }. Failure → { suggestion } naming the op that failed or pointing at path issues. Unsupported ops (e.g. seconds-based trim) throw NOT_IMPLEMENTED.`,
  inputSchema: {
    type: 'object',
    properties: {
      inputPath: { type: 'string', description: 'Absolute path to the source WAV file.' },
      operations: {
        type: 'array',
        description: 'Ordered list of operations to apply.',
        items: {
          type: 'object',
          properties: {
            tool: { type: 'string', enum: [...VALID_TOOLS] },
            params: { type: 'object' },
          },
          required: ['tool'],
        },
      },
    },
    required: ['inputPath', 'operations'],
  },
  async handler(params): Promise<OperationResult> {
    const inputPath = params.inputPath as string;
    const operations = params.operations as AudioProcessingOp[];

    if (!inputPath || typeof inputPath !== 'string') {
      return {
        success: false,
        action: 'process_audio',
        message: 'process_audio requires a string inputPath',
        error: 'Missing inputPath',
        suggestion: 'Pass inputPath="/absolute/path/to.wav". Agents should first call export_audio to produce a file.',
      };
    }
    if (!fs.existsSync(inputPath)) {
      return {
        success: false,
        action: 'process_audio',
        message: `process_audio: input file not found: ${inputPath}`,
        error: 'FILE_NOT_FOUND',
        suggestion: 'Verify the path. For scene audio, call export_audio first to render the WAV.',
      };
    }
    if (!Array.isArray(operations) || operations.length === 0) {
      return {
        success: false,
        action: 'process_audio',
        message: 'process_audio requires a non-empty operations array',
        error: 'Missing operations',
        suggestion: `Pass operations=[{tool:"normalize"}, ...]. Supported tools: ${VALID_TOOLS.join(', ')}.`,
      };
    }

    const { AudioToolInstallerService } = await import('../services/audio-tool-installer');
    const binary = AudioToolInstallerService.getBinaryPath();
    const { execFile } = await import('child_process');
    const { promisify } = await import('util');
    const execFileAsync = promisify(execFile);

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-process-audio-'));
    const intermediates: string[] = [];
    let current = inputPath;
    const opsApplied: string[] = [];

    try {
      for (let i = 0; i < operations.length; i++) {
        const op = operations[i];
        const out = path.join(workDir, `step-${i}-${op.tool}.wav`);
        // D-868: compress runs the bundled ffmpeg's acompressor (ffmpeg-compress.ts), not sas-audio-tool.
        if (op.tool === 'compress') {
          try {
            await runFfmpegCompress(current, out, op.params ?? {});
          } catch (err) {
            const code = err instanceof FfmpegError ? err.code : 'FFMPEG_FAILED';
            const msg = err instanceof Error ? err.message : String(err);
            return {
              success: false,
              action: 'process_audio',
              message: `process_audio: op ${i} (compress) — ${msg}`,
              error: code,
              suggestion:
                code === 'INVALID_PARAM'
                  ? 'compress takes threshold in dBFS within [-60, 0] (default -20) and ratio within [1, 20] (default 4).'
                  : code === 'FFMPEG_MISSING'
                    ? `Tell the user: ${FFMPEG_MISSING_MESSAGE} The other process_audio ops do not need ffmpeg.`
                    : 'Check the input file is a valid WAV or AIFF.',
            };
          }
          if (current !== inputPath) intermediates.push(current);
          current = out;
          opsApplied.push(op.tool);
          continue;
        }
        let args: string[];
        // Trim takes seconds, but the bundled sas-audio-tool's trim-range
        // requires sample-indexed args. Probe the current file's sample
        // rate via extractAudioFeatures (one extra spawn per trim op, ~30ms)
        // and convert. All other ops use the sync buildArgs path.
        if (op.tool === 'trim') {
          const trimResult = await buildTrimArgs(op, current, out);
          if ('error' in trimResult) {
            return {
              success: false,
              action: 'process_audio',
              message: `process_audio: op ${i} (trim) — ${trimResult.error}`,
              error: trimResult.code,
              suggestion: trimResult.suggestion,
            };
          }
          args = trimResult.args;
        } else if (op.tool === 'time-stretch') {
          // Time-stretch needs a real source BPM (the input's current tempo).
          // Resolve it out-of-band: explicit param, else an async tempo probe.
          // Never default source = target — that produces a 1.0 ratio no-op.
          const tsResult = await buildTimeStretchArgs(op, current, out);
          if ('error' in tsResult) {
            return {
              success: false,
              action: 'process_audio',
              message: `process_audio: op ${i} (time-stretch) — ${tsResult.error}`,
              error: tsResult.code,
              suggestion: tsResult.suggestion,
            };
          }
          args = tsResult.args;
        } else {
          try {
            args = buildArgs(op, current, out);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return {
              success: false,
              action: 'process_audio',
              message: `process_audio: op ${i} (${op.tool}) — ${msg}`,
              error: 'NOT_IMPLEMENTED',
              suggestion: `The bundled tool doesn't support that form of ${op.tool}. Check 'sas-audio-tool ${op.tool} --help' for accepted flags.`,
            };
          }
        }
        try {
          await execFileAsync(binary, args, { timeout: 30_000 });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            success: false,
            action: 'process_audio',
            message: `process_audio: op ${i} (${op.tool}) failed`,
            error: msg,
            suggestion: `Check the input file is valid and the op params are in range. Run 'sas-audio-tool ${op.tool} --help' for details.`,
          };
        }
        if (current !== inputPath) intermediates.push(current);
        current = out;
        opsApplied.push(op.tool);
      }

      return {
        success: true,
        action: 'process_audio',
        message: `Applied ${opsApplied.length} op(s): ${opsApplied.join(' → ')}`,
        changes: { outputPath: current, opsApplied, workDir },
      };
    } finally {
      for (const p of intermediates) {
        try {
          fs.unlinkSync(p);
        } catch {
          /* ignore */
        }
      }
    }
  },
};

function buildArgs(op: AudioProcessingOp, input: string, output: string): string[] {
  const io = ['--input', input, '--output', output];
  switch (op.tool) {
    case 'normalize':
      return ['normalize', ...io];
    case 'compress':
      // Runs the bundled ffmpeg (runFfmpegCompress in the handler loop). Reaching here is a bug.
      throw new Error('compress is handled by runFfmpegCompress; should not reach buildArgs');
    case 'eq': {
      const args = ['eq', ...io];
      const p = op.params ?? {};
      let freq = 1000;
      let gainDb = 0;
      if (p.low_gain) {
        freq = 120;
        gainDb = p.low_gain;
      } else if (p.high_gain) {
        freq = 8000;
        gainDb = p.high_gain;
      } else if (p.mid_gain) {
        freq = 1000;
        gainDb = p.mid_gain;
      }
      args.push('--freq', String(freq), '--gain-db', String(gainDb));
      return args;
    }
    case 'reverb': {
      const args = ['reverb', ...io];
      if (op.params?.room_size !== undefined) args.push('--room-size', String(op.params.room_size));
      if (op.params?.dry_wet !== undefined) args.push('--wet-level', String(op.params.dry_wet));
      return args;
    }
    case 'pitch-shift':
      return ['pitch-shift', ...io, '--semitones', String(op.params.semitones)];
    case 'time-stretch':
      // Handled out-of-band by buildTimeStretchArgs (needs an async tempo
      // probe to resolve source BPM when not supplied). Reaching here is a bug.
      throw new Error('time-stretch is handled by buildTimeStretchArgs; should not reach buildArgs');
    case 'filter':
      return ['filter', ...io, '--type', op.params.type, '--cutoff-hz', String(op.params.cutoff)];
    case 'gain':
      return ['gain', ...io, '--db', String(op.params.db)];
    case 'limit':
      return ['limit', ...io];
    case 'trim':
      // Handled out-of-band in the handler loop because it needs an async
      // sample-rate probe to convert seconds → samples.
      throw new Error('trim is handled by buildTrimArgs; should not reach buildArgs');
    default: {
      const exhaustive: never = op;
      throw new Error(`Unknown op: ${JSON.stringify(exhaustive)}`);
    }
  }
}

interface TrimArgsError {
  error: string;
  code: string;
  suggestion: string;
}
interface TrimArgsOk {
  args: string[];
}

async function buildTrimArgs(
  op: Extract<AudioProcessingOp, { tool: 'trim' }>,
  input: string,
  output: string,
): Promise<TrimArgsOk | TrimArgsError> {
  const startSec = typeof op.params?.start === 'number' ? op.params.start : 0;
  const endSecParam = typeof op.params?.end === 'number' ? op.params.end : undefined;
  if (startSec < 0) {
    return {
      error: `start must be >= 0 (got ${startSec})`,
      code: 'INVALID_TRIM_START',
      suggestion: 'Pass start in seconds (>= 0).',
    };
  }
  if (endSecParam !== undefined && endSecParam <= startSec) {
    return {
      error: `end (${endSecParam}) must be > start (${startSec})`,
      code: 'INVALID_TRIM_RANGE',
      suggestion: 'Pass end > start, both in seconds.',
    };
  }
  // Probe the current file's sample rate + duration to convert seconds → samples.
  const probe = await extractAudioFeatures(input);
  if (!probe.success || !probe.features) {
    return {
      error: probe.error ?? 'failed to probe input file',
      code: 'TRIM_PROBE_FAILED',
      suggestion: 'Verify the input file is a readable audio file.',
    };
  }
  const sr = probe.features.sampleRate;
  const endSec = endSecParam ?? probe.features.durationSeconds;
  if (endSec > probe.features.durationSeconds + 0.001) {
    return {
      error: `end (${endSec}s) exceeds file duration (${probe.features.durationSeconds}s)`,
      code: 'INVALID_TRIM_END',
      suggestion: 'Clamp end to the file duration, or omit end to trim to the end.',
    };
  }
  const startSample = Math.round(startSec * sr);
  const durationSamples = Math.round((endSec - startSec) * sr);
  if (durationSamples <= 0) {
    return {
      error: 'trim duration in samples is zero',
      code: 'INVALID_TRIM_RANGE',
      suggestion: 'Pass a non-empty range — start < end.',
    };
  }
  // bpm + meter are required by the binary's argparse but ignored when
  // start-sample/duration-samples are present. Pass nominal values.
  return {
    args: [
      'trim-range',
      '--input',
      input,
      '--output',
      output,
      '--bpm',
      '120',
      '--meter',
      '4',
      '--start-sample',
      String(startSample),
      '--duration-samples',
      String(durationSamples),
    ],
  };
}

/**
 * Build `time-stretch` args with a REAL source BPM.
 *
 * The bundled binary computes its stretch ratio as `target_bpm / source_bpm`,
 * so a correct source BPM is mandatory. The SDK op may omit it; when it does we
 * detect the input's tempo via `extractAudioFeatures`. We never fall back to
 * `source = target` — that yields a 1.0 ratio (a silent no-op), which was the
 * original bug.
 */
async function buildTimeStretchArgs(
  op: Extract<AudioProcessingOp, { tool: 'time-stretch' }>,
  input: string,
  output: string,
): Promise<TrimArgsOk | TrimArgsError> {
  const targetBpm = op.params.target_bpm;
  if (!Number.isFinite(targetBpm) || targetBpm <= 0) {
    return {
      error: `target_bpm must be > 0 (got ${targetBpm})`,
      code: 'INVALID_TARGET_BPM',
      suggestion: 'Pass target_bpm as a positive number — the BPM you want the output to play at.',
    };
  }

  // Explicit source_bpm wins; otherwise detect the input's current tempo.
  let sourceBpm = op.params.source_bpm;
  if (sourceBpm == null) {
    const probe = await extractAudioFeatures(input);
    if (
      !probe.success ||
      !probe.features ||
      !Number.isFinite(probe.features.bpm) ||
      probe.features.bpm <= 0
    ) {
      return {
        error: probe.error ?? 'could not detect the input tempo',
        code: 'SOURCE_BPM_UNKNOWN',
        suggestion:
          "Pass source_bpm explicitly (the input clip's current tempo) — the tool couldn't auto-detect it.",
      };
    }
    sourceBpm = probe.features.bpm;
  }

  if (!Number.isFinite(sourceBpm) || sourceBpm <= 0) {
    return {
      error: `source_bpm must be > 0 (got ${sourceBpm})`,
      code: 'INVALID_SOURCE_BPM',
      suggestion: 'Pass source_bpm as a positive number — the input clip\'s current tempo.',
    };
  }

  return {
    args: [
      'time-stretch',
      '--input',
      input,
      '--output',
      output,
      '--source-bpm',
      String(sourceBpm),
      '--target-bpm',
      String(targetBpm),
    ],
  };
}

export const audioBridgeTools: ToolDefinition[] = [process_audio];
