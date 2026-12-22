/**
 * The `trim` audio operation, in seconds, as arguments for the bundled sas-audio-tool. Its `trim-range` counts samples,
 * so the file's own rate is read first. Shared by the process_audio tool and the plugin host's processAudio.
 */
import type { AudioProcessingOp } from '../../shared/types/plugin-sdk.types';
import { extractAudioFeatures } from './audio-feature-service';

export interface TrimArgsError {
  error: string;
  code: string;
  suggestion: string;
}
export interface TrimArgsOk {
  args: string[];
}

export async function buildTrimArgs(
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
