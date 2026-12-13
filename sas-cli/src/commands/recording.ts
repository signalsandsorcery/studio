/**
 * sas recording — start / stop an input recording.
 *
 * S-871 P12 (D-714): hand-written so `sas recording start` always reaches the app. The generated command came from
 * the cached actions manifest, which leaves out tools the open project cannot run: on a project made with the new
 * engine the CLI answered "unknown command" instead of the app's typed refusal. Now the app answers either way (in
 * the 6.0.0 preview: `unsupported_in_core_project`, "Recording is coming in the next update").
 *
 * Maps to the recording_start / recording_stop tools (sas-app src/main/tools/recording-tools.ts).
 */

import { Command } from 'commander';
import { SASClient } from '../client';
import { printToolResult, exitCodeFromToolResult, type OperationResultLike } from '../output';

/** The hand-written verbs and the tools they run. */
export const RECORDING_COMMANDS: ReadonlyArray<{ verb: string; tool: string; description: string }> = [
  { verb: 'start', tool: 'recording_start', description: 'Start recording from the audio input (optional deviceId)' },
  { verb: 'stop', tool: 'recording_stop', description: 'Stop the current recording' },
];

/** `--device-id <id>` as the tool's `deviceId` param (only `start` takes it). */
export function recordingParams(verb: string, opts: { deviceId?: string }): Record<string, unknown> {
  return verb === 'start' && typeof opts.deviceId === 'string' && opts.deviceId !== '' ? { deviceId: opts.deviceId } : {};
}

export function registerRecordingCommand(program: Command): void {
  const recording = program.command('recording').description('Record from the audio input');
  for (const { verb, tool, description } of RECORDING_COMMANDS) {
    const cmd = recording.command(verb).description(description);
    if (verb === 'start') cmd.option('--device-id <id>', 'Input device id (platform default when omitted)');
    cmd.action(async (opts: { deviceId?: string }) => {
      const client = new SASClient(program.opts());
      const envelope = await client.execute<OperationResultLike>(tool, recordingParams(verb, opts));
      printToolResult(envelope);
      process.exit(exitCodeFromToolResult(envelope));
    });
  }
}
