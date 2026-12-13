"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.RECORDING_COMMANDS = void 0;
exports.recordingParams = recordingParams;
exports.registerRecordingCommand = registerRecordingCommand;
const client_1 = require("../client");
const output_1 = require("../output");
/** The hand-written verbs and the tools they run. */
exports.RECORDING_COMMANDS = [
    { verb: 'start', tool: 'recording_start', description: 'Start recording from the audio input (optional deviceId)' },
    { verb: 'stop', tool: 'recording_stop', description: 'Stop the current recording' },
];
/** `--device-id <id>` as the tool's `deviceId` param (only `start` takes it). */
function recordingParams(verb, opts) {
    return verb === 'start' && typeof opts.deviceId === 'string' && opts.deviceId !== '' ? { deviceId: opts.deviceId } : {};
}
function registerRecordingCommand(program) {
    const recording = program.command('recording').description('Record from the audio input');
    for (const { verb, tool, description } of exports.RECORDING_COMMANDS) {
        const cmd = recording.command(verb).description(description);
        if (verb === 'start')
            cmd.option('--device-id <id>', 'Input device id (platform default when omitted)');
        cmd.action(async (opts) => {
            const client = new client_1.SASClient(program.opts());
            const envelope = await client.execute(tool, recordingParams(verb, opts));
            (0, output_1.printToolResult)(envelope);
            process.exit((0, output_1.exitCodeFromToolResult)(envelope));
        });
    }
}
//# sourceMappingURL=recording.js.map