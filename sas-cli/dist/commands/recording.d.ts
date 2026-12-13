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
/** The hand-written verbs and the tools they run. */
export declare const RECORDING_COMMANDS: ReadonlyArray<{
    verb: string;
    tool: string;
    description: string;
}>;
/** `--device-id <id>` as the tool's `deviceId` param (only `start` takes it). */
export declare function recordingParams(verb: string, opts: {
    deviceId?: string;
}): Record<string, unknown>;
export declare function registerRecordingCommand(program: Command): void;
//# sourceMappingURL=recording.d.ts.map